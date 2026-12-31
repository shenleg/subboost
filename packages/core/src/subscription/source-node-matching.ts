// 为同批订阅源节点分配精确连接、别名和原名匹配，保留刷新时的引用归属。
import { buildNodeContentKey, type NodeContentKeyOptions } from "../node-identity";
import type { ParsedNode } from "../types/node";
import { isSubscriptionInfoNodeName } from "./info-node-name";
import { getNodeOriginName, getNodeSourceIds, normalizeNodeOriginName, ORIGIN_NAME_KEY } from "./node-source-state";

// 精确匹配失败才逐级忽略连接地址，避免每次刷新都计算多套指纹。
const FALLBACK_SCOPES: readonly NodeContentKeyOptions[] = [
  { ignoreServer: true },
  { ignoreServer: true, ignorePort: true },
  { ignoreServer: true, ignorePort: true, ignoreSni: true, ignoreServername: true },
];

/** 返回节点的原始来源名称；旧记录未保存原名时使用节点名。 */
export function originOf(node: ParsedNode): string {
  return getNodeOriginName(node).trim() || node.name;
}

function indexOrigin(map: Map<string, string | null>, key: string, origin: string) {
  const previous = map.get(key);
  if (previous === undefined) map.set(key, origin);
  else if (previous !== origin) map.set(key, null);
}

/**
 * 为本次刷新建立匹配索引。同一新节点只能被消费一次；同名时优先匹配精确连接。
 * @param stateNodes 已保存的节点，用于识别上游重命名与同名连接。
 * @param parsedNodes 最新的来源节点。
 * @param options 当前来源、匹配策略与预先编译的删除条件。
 * @returns 匹配接口、仍有效的原名集合和未消费的新节点。
 */
export function createSourceNodeMatcher(
  stateNodes: ParsedNode[],
  parsedNodes: ParsedNode[],
  options: { sourceId: string; smart: boolean; newSource: boolean; exactDeletions: boolean; isDeleted: (node: ParsedNode) => boolean },
) {
  const { sourceId, smart, newSource, exactDeletions, isDeleted } = options;
  const exactKeys = new WeakMap<ParsedNode, string>();
  const exactOf = (node: ParsedNode) => {
    let key = exactKeys.get(node);
    if (key === undefined) {
      key = buildNodeContentKey(node);
      exactKeys.set(node, key);
    }
    return key;
  };
  const keyOf = (node: ParsedNode) => `${originOf(node).trim()}\u0000${exactOf(node)}`;
  const freshOrdered: ParsedNode[] = [];
  const freshSeenKeys = new Set<string>();
  const origins = new Set<string>();
  const freshByOrigin = new Map<string, ParsedNode[]>();
  const exactOrigins = new Map<string, string | null>();

  for (const raw of parsedNodes) {
    const node = normalizeNodeOriginName(raw);
    const origin = originOf(node);
    if (!origin || isDeleted(node)) continue;
    const key = keyOf(node);
    if (freshSeenKeys.has(key)) continue;
    freshSeenKeys.add(key);
    freshOrdered.push(node);
    origins.add(origin);
    const list = freshByOrigin.get(origin);
    if (list) list.push(node);
    else freshByOrigin.set(origin, [node]);
    if (smart) indexOrigin(exactOrigins, exactOf(node), origin);
  }

  const fallbackOrigins = new Map<NodeContentKeyOptions, Map<string, string | null>>();
  const splitOrigins = new Map<string, string>();
  const reservedSplitOrigins = new Set<string>();
  let splitOriginsResolved = false;
  const renamedConnections = new Map<ParsedNode, ParsedNode>();
  const reservedFresh = new Map<string, ParsedNode>();
  const consumed = new Set<ParsedNode>();
  const originOffsets = new Map<string, number>();

  const resolveConnectionSplits = () => {
    if (splitOriginsResolved || !smart || newSource) return;
    splitOriginsResolved = true;
    if (![...exactOrigins.values()].includes(null)) return;
    const storedByContent = new Map<string, ParsedNode | null>();
    const storedOrigins = new Set<string>();
    for (const node of stateNodes) {
      const ids = getNodeSourceIds(node);
      if (ids.length && !ids.includes(sourceId)) continue;
      storedOrigins.add(originOf(node));
      storedOrigins.add(node.name.trim());
      const key = exactOf(node);
      storedByContent.set(key, storedByContent.has(key) || ids.length !== 1 ? null : node);
    }
    // 旧版每个连接只保存一个名称；有多个新别名时只迁移一条明确的旧绑定。
    for (const node of freshOrdered) {
      const key = exactOf(node);
      if (exactOrigins.get(key) !== null || splitOrigins.has(key)) continue;
      const stored = storedByContent.get(key);
      const origin = originOf(node);
      if (!stored || origins.has(originOf(stored)) || origins.has(stored.name.trim())) continue;
      if (isSubscriptionInfoNodeName(origin) || isSubscriptionInfoNodeName(originOf(stored))) continue;
      if (storedOrigins.has(origin) || freshByOrigin.get(origin)?.length !== 1) continue;
      splitOrigins.set(key, origin);
      reservedSplitOrigins.add(origin);
    }
  };

  // 先为换名或互换名称的连接保留节点，防止同名匹配抢占另一条连接。
  if (smart && !newSource) {
    if ([...exactOrigins.values()].includes(null)) resolveConnectionSplits();
    const uniqueStored = new Map<string, ParsedNode | null>();
    for (const stored of stateNodes) {
      if (!getNodeSourceIds(stored).includes(sourceId)) continue;
      const key = exactOf(stored);
      uniqueStored.set(key, uniqueStored.has(key) ? null : stored);
    }
    for (const [key, stored] of uniqueStored) {
      if (!stored) continue;
      const previousOrigin = originOf(stored);
      const origin = exactOrigins.get(key);
      if (!origin || origin === previousOrigin || isSubscriptionInfoNodeName(origin) ||
        isSubscriptionInfoNodeName(previousOrigin)) continue;
      const matches = freshByOrigin.get(origin);
      if (matches?.length !== 1) continue;
      const previousMatches = freshByOrigin.get(previousOrigin);
      // 原名仍在、且没有被另一个已知连接复用时，应保留原绑定（例如机场换服务器）。
      if (previousMatches?.length && !previousMatches.some(node => {
        const owner = uniqueStored.get(exactOf(node));
        return owner && owner !== stored;
      })) continue;
      renamedConnections.set(stored, matches[0]);
    }
    for (const fresh of renamedConnections.values()) {
      freshByOrigin.delete(originOf(fresh));
    }
  }

  // 同原名有多个连接时，先配对未变化的连接，避免重排时互换用户配置。
  if (freshOrdered.length > freshByOrigin.size || exactDeletions) {
    const storedKeys = new Set<string>();
    for (const stored of stateNodes) {
      const ids = getNodeSourceIds(stored);
      if (!ids.length || ids.includes(sourceId)) storedKeys.add(keyOf(stored));
    }
    for (const [origin, list] of freshByOrigin) {
      freshByOrigin.set(origin, list.filter((fresh) => {
        const key = keyOf(fresh);
        if (!storedKeys.has(key)) return true;
        reservedFresh.set(key, fresh);
        return false;
      }));
    }
  }

  const inferOrigin = (node: ParsedNode): string | null => {
    if (!smart) return null;
    const exact = exactOrigins.get(exactOf(node));
    if (exact) return exact;
    for (const scope of FALLBACK_SCOPES) {
      let candidates = fallbackOrigins.get(scope);
      if (!candidates) {
        candidates = new Map();
        for (const fresh of freshOrdered) {
          indexOrigin(candidates, buildNodeContentKey(fresh, scope), originOf(fresh));
        }
        fallbackOrigins.set(scope, candidates);
      }
      const origin = candidates.get(buildNodeContentKey(node, scope));
      if (origin) return origin;
    }
    return null;
  };

  return {
    origins,
    resolveOrigin(node: ParsedNode, { displayFallback, sourceLinked = false }: { displayFallback: boolean; sourceLinked?: boolean }) {
      const savedOrigin = typeof node[ORIGIN_NAME_KEY] === "string" ? node[ORIGIN_NAME_KEY].trim() : "";
      if (savedOrigin && origins.has(savedOrigin)) return savedOrigin;
      const split = sourceLinked && splitOrigins.size ? splitOrigins.get(exactOf(node)) : undefined;
      if (split) return split;
      const inferred = inferOrigin(node);
      if (inferred && !reservedSplitOrigins.has(inferred)) return inferred;
      const candidate = node.name.trim();
      if (displayFallback && candidate && freshOrdered.some((item) => originOf(item) === candidate && item.type === node.type)) {
        return candidate;
      }
      return savedOrigin || null;
    },
    takeRenamed(stored: ParsedNode) {
      const fresh = renamedConnections.get(stored);
      if (fresh) consumed.add(fresh);
      return fresh;
    },
    take(origin: string, stored: ParsedNode): ParsedNode | null {
      if (reservedFresh.size && originOf(stored) === origin) {
        const key = keyOf(stored);
        const exact = reservedFresh.get(key);
        if (exact) {
          reservedFresh.delete(key);
          consumed.add(exact);
          return exact;
        }
      }
      const offset = originOffsets.get(origin) ?? 0;
      const fresh = freshByOrigin.get(origin)?.[offset];
      if (!fresh) return null;
      originOffsets.set(origin, offset + 1);
      consumed.add(fresh);
      return fresh;
    },
    keyOf,
    *remaining() {
      for (const node of freshOrdered) if (!consumed.has(node)) yield node;
    },
  };
}
