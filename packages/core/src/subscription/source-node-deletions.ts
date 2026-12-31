// 解析和匹配订阅节点的删除记录，兼容旧格式与同名节点。
import { buildScopedNodeIdentityKey } from "../node-identity";
import { getNodeEndpointError } from "../node-endpoint";
import { formatNodeNameFromTemplate } from "../node-name-template";
import type { ParsedNode } from "../types/node";
import { getNodeOriginName, getNodeSourceIds, ORIGIN_NAME_KEY } from "./node-source-state";

export type DeletedNodeDescriptor = {
  originName?: unknown;
  name?: unknown;
  node?: ParsedNode;
};

type MatchOptions = {
  sourceId?: string;
  lastTag?: string;
  lastNameTemplate?: string;
  saved?: boolean;
  stateNodes?: ParsedNode[];
};

/** 将可选字段归一为去除空白的非空字符串；无有效内容时返回 undefined。 */
export function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** 判断删除记录中的值是否含有可用于精确匹配的节点信息。 */
export function isDeletedNodeSnapshot(value: unknown): value is ParsedNode {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  return Boolean(normalizeOptionalString(node.name) && normalizeOptionalString(node.type) && !getNodeEndpointError(node));
}

/**
 * 按批次索引删除记录；精确记录优先于同原名的旧标记。
 * @param nodes 本批次可参与匹配的节点。
 * @param deletedNodeNames 旧格式的原名或显示名。
 * @param deletedNodes 精确节点快照或带原名的显示名。
 * @param options 当前来源、旧命名规则和已有节点；saved 表示显示名已完成去重。
 * @returns 判断给定节点应否被移除的函数。
 */
export function createDeletedNodeMatcher(
  nodes: ParsedNode[],
  deletedNodeNames: string[],
  deletedNodes: DeletedNodeDescriptor[] = [],
  options: MatchOptions = {},
) {
  const coarse = new Set(deletedNodeNames.map(normalizeOptionalString).filter((name) => name !== undefined));
  const exact = new Map<string, Set<string>>();
  const displays = new Map<string, Set<string>>();
  for (const item of Array.isArray(deletedNodes) ? deletedNodes : []) {
    const snapshot = isDeletedNodeSnapshot(item?.node) ? item.node : undefined;
    const origin = normalizeOptionalString(item?.originName) ??
      (snapshot && normalizeOptionalString(snapshot[ORIGIN_NAME_KEY] ?? snapshot.name));
    if (!origin) continue;
    const name = normalizeOptionalString(item.name);
    if (snapshot) {
      const key = buildScopedNodeIdentityKey(origin, snapshot);
      const ids = getNodeSourceIds(snapshot);
      const previous = exact.get(key);
      // 空集合表示历史快照未记录来源，匹配时不能限制到某个来源。
      if (!previous || !ids.length) {
        exact.set(key, new Set(ids));
      } else if (previous.size) {
        for (const id of ids) previous.add(id);
      }
    } else if (name) {
      const names = displays.get(origin) ?? new Set<string>();
      names.add(name);
      displays.set(origin, names);
    } else continue;
    coarse.delete(origin);
  }

  if (!coarse.size && !exact.size && !displays.size) return () => false;
  const counts = new Map<string, number>();
  const survivingKeys = new Set<string>();
  const countOrigin = (node: ParsedNode) => {
    const origin = getNodeOriginName(node).trim();
    counts.set(origin, (counts.get(origin) ?? 0) + 1);
  };
  if (coarse.size || displays.size) {
    // 单来源刷新也可能遇到来自其他来源的同名节点，不能按旧原名全部移除。
    if (options.sourceId && options.stateNodes) {
      for (const node of options.stateNodes) {
        const ids = getNodeSourceIds(node);
        const origin = getNodeOriginName(node).trim();
        const names = displays.get(origin);
        if (ids.length && !ids.includes(options.sourceId)) {
          if (!names) countOrigin(node);
          continue;
        }
        // 上游可以为仍保留的连接复用已删除节点的显示名。
        const display = normalizeOptionalString(node.name);
        if (names && display && !names.has(display)) {
          survivingKeys.add(buildScopedNodeIdentityKey(origin, node));
        }
      }
    }
    for (const node of nodes) {
      if (survivingKeys.size && survivingKeys.has(buildScopedNodeIdentityKey(getNodeOriginName(node), node))) continue;
      countOrigin(node);
    }
  }

  return (node: ParsedNode): boolean => {
    const origin = getNodeOriginName(node).trim();
    if (exact.size || survivingKeys.size) {
      const key = buildScopedNodeIdentityKey(origin, node);
      const deletedIds = exact.get(key);
      if (deletedIds) {
        const ids = options.sourceId ? [options.sourceId] : getNodeSourceIds(node);
        if (!deletedIds.size || ids.every((id) => deletedIds.has(id))) return true;
      }
      if (survivingKeys.has(key)) return false;
    }
    const names = displays.get(origin);
    if (!names && !coarse.size) return false;
    const display = normalizeOptionalString(node.name);
    // 只有保存后的列表才具备最终唯一的显示名。
    const ambiguous = (counts.get(origin) ?? 0) > 1;
    if ((!ambiguous || options.saved) && display && names?.has(display)) return true;
    if (ambiguous) return false;
    if (coarse.has(origin)) return true;
    if (!options.sourceId) return false;
    if (display && coarse.has(display)) return true;
    const previous = formatNodeNameFromTemplate({
      originName: origin, tag: options.lastTag, template: options.lastNameTemplate,
    });
    return Boolean(previous && (coarse.has(previous) || names?.has(previous)));
  };
}
