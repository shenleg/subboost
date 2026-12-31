// 协调订阅节点刷新，保留管理员的命名、配置引用和来源归属。
import { formatNodeNameFromTemplate } from "../node-name-template";
import type { ParsedNode } from "../types/node";
import { stripImportedNodeControlFields } from "./imported-node-controls";
import { createDeletedNodeMatcher, normalizeOptionalString, type DeletedNodeDescriptor } from "./source-node-deletions";
import { createSourceNodeMatcher, originOf } from "./source-node-matching";
import { finishSourceRefreshPlan, type PlannedSourceNode } from "./source-node-refresh-plan";
import {
  getNodeOriginName, getNodeSourceIds, normalizeNodeOriginName, ORIGIN_NAME_KEY, SOURCE_IDS_KEY, withoutNodeSourceIds,
} from "./node-source-state";

export { createDeletedNodeMatcher, isDeletedNodeSnapshot } from "./source-node-deletions";
export type { DeletedNodeDescriptor } from "./source-node-deletions";

export type SourceRefreshDescriptor = {
  sourceId: string;
  currentTag?: string;
  currentNameTemplate?: string;
  lastTag?: string;
  lastNameTemplate?: string;
  treatAsNewSource?: boolean;
  smartNodeMatchingEnabled?: boolean;
  deletedNodes?: DeletedNodeDescriptor[];
};

export type MergeSourceNodesResult = {
  nodes: ParsedNode[];
  renameMap: Map<string, string>;
};

/** 将已解析的节点套用当前来源的命名规则，返回剥离导入控制字段的节点副本。 */
export function prepareSourceParsedNodes(
  nodes: ParsedNode[],
  descriptor: Pick<SourceRefreshDescriptor, "currentTag" | "currentNameTemplate">,
): ParsedNode[] {
  const tag = normalizeOptionalString(descriptor.currentTag);
  const template = normalizeOptionalString(descriptor.currentNameTemplate);
  return nodes.map((node) => {
    const clean = stripImportedNodeControlFields(node);
    const originName = getNodeOriginName(clean).trim();
    const name = formatNodeNameFromTemplate({ originName, tag, template }) || originName;
    return { ...clean, name, [ORIGIN_NAME_KEY]: originName };
  });
}

/** 移除指定来源的归属；仍属于其他来源的节点保留，返回新列表和空改名表。 */
export function detachSourceNodesFromState(stateNodes: ParsedNode[], sourceId: string): MergeSourceNodesResult {
  const removed = new Set([sourceId]);
  const nodes: ParsedNode[] = [];
  for (const rawNode of stateNodes) {
    const next = withoutNodeSourceIds(normalizeNodeOriginName(rawNode), removed);
    if (next) nodes.push(next);
  }
  return { nodes, renameMap: new Map() };
}

/**
 * 合并来源刷新结果，保留用户命名、删除记录与多来源归属。
 * @param stateNodes 当前保存的节点顺序和归属。
 * @param parsedNodes 已应用当前来源命名模板的新节点。
 * @param deletedNodeNames 旧格式中的删除标记。
 * @param descriptor 来源标识、旧命名规则、匹配策略与精确删除记录。
 * @returns 合并后的节点及实际发生的名称迁移。
 */
export function mergeParsedSourceNodes(
  stateNodes: ParsedNode[], parsedNodes: ParsedNode[], deletedNodeNames: string[], descriptor: SourceRefreshDescriptor,
): MergeSourceNodesResult {
  const { sourceId } = descriptor;
  const lastTag = normalizeOptionalString(descriptor.lastTag);
  const lastNameTemplate = normalizeOptionalString(descriptor.lastNameTemplate);
  const newSource = descriptor.treatAsNewSource === true;
  const smart = descriptor.smartNodeMatchingEnabled !== false;
  const isDeleted = createDeletedNodeMatcher(parsedNodes, deletedNodeNames, descriptor.deletedNodes, {
    sourceId, lastTag, lastNameTemplate, stateNodes,
  });
  const matcher = createSourceNodeMatcher(stateNodes, parsedNodes, {
    sourceId, smart, newSource, exactDeletions: Boolean(descriptor.deletedNodes?.length), isDeleted,
  });
  const planned: PlannedSourceNode[] = [];
  const removed = new Set([sourceId]);
  let hadSourceNodes = false;

  const isUserRenamed = (name: string, originName: string) => !newSource && name !== formatNodeNameFromTemplate({
    originName, tag: lastTag, template: lastNameTemplate,
  });
  const mergePair = (stored: ParsedNode, fresh: ParsedNode, origin: string, name: string, otherIds: string[]): ParsedNode => {
    // 管理员的内部附加设置随旧节点保留；来源和原名以本轮匹配为准。
    const preserved = Object.fromEntries(Object.entries(stored).filter(([key]) =>
      key.startsWith("_") && key !== ORIGIN_NAME_KEY && key !== SOURCE_IDS_KEY));
    const sourceIds = [...new Set([...otherIds, sourceId].map(id => id.trim()).filter(Boolean))];
    return { ...fresh, ...preserved, name, [ORIGIN_NAME_KEY]: origin, [SOURCE_IDS_KEY]: sourceIds };
  };

  for (const raw of stateNodes) {
    const node = normalizeNodeOriginName(raw);
    const ids = getNodeSourceIds(node);
    const displayFallback = smart || !normalizeOptionalString(raw[ORIGIN_NAME_KEY]);
    if (ids.includes(sourceId)) {
      hadSourceNodes = true;
      const previousOrigin = originOf(node);
      const renamed = matcher.takeRenamed(raw);
      const origin = renamed ? originOf(renamed)
        : matcher.resolveOrigin(node, { displayFallback, sourceLinked: true }) ?? previousOrigin;
      const fresh = renamed ?? (origin ? matcher.take(origin, node) : null);
      const base = withoutNodeSourceIds(node, removed);
      if (!fresh) {
        if (base) planned.push({ node: base, oldName: base.name, fixedName: true });
        continue;
      }
      const fixedName = Boolean(previousOrigin && isUserRenamed(node.name, previousOrigin));
      const merged = mergePair(node, fresh, origin || originOf(fresh), fixedName ? node.name : fresh.name,
        base ? getNodeSourceIds(base) : ids.filter(id => id !== sourceId));
      planned.push({ node: merged, oldName: node.name, fixedName });
      continue;
    }

    if (!ids.length && matcher.origins.size) {
      const origin = matcher.resolveOrigin(node, { displayFallback });
      if (origin && matcher.origins.has(origin)) {
        hadSourceNodes = true;
        const fresh = matcher.take(origin, node);
        if (fresh) {
          const fixedName = isUserRenamed(node.name, origin);
          const merged = mergePair(node, fresh, origin, fixedName ? node.name : fresh.name, []);
          planned.push({ node: merged, oldName: node.name, fixedName });
        }
        continue;
      }
    }
    planned.push({ node, oldName: node.name, fixedName: true });
  }

  let baseByKey: Map<string, PlannedSourceNode> | undefined;
  const newNodes: ParsedNode[] = [];
  for (const node of matcher.remaining()) {
    // 全部来源节点都已匹配时，没必要再建立跨来源的指纹索引。
    if (smart) baseByKey ??= new Map(planned.map(item => [matcher.keyOf(item.node), item]));
    const existing = baseByKey?.get(matcher.keyOf(node));
    if (existing) {
      const saved = existing.node;
      existing.node = mergePair(saved, node, originOf(node), saved.name, getNodeSourceIds(saved));
    } else {
      newNodes.push({ ...node, [ORIGIN_NAME_KEY]: originOf(node), [SOURCE_IDS_KEY]: [sourceId] });
    }
  }
  return finishSourceRefreshPlan(planned, newNodes, sourceId, hadSourceNodes);
}
