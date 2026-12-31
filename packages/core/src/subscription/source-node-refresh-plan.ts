// 保留已存节点顺序，将新增节点插在同来源末尾，并生成唯一名称与引用迁移表。
import type { ParsedNode } from "../types/node";
import { getNodeSourceIds, makeUniqueName } from "./node-source-state";

export type PlannedSourceNode = {
  node: ParsedNode;
  oldName: string | null;
  fixedName: boolean;
};

/**
 * 将已配对的旧节点与本次新增节点组合为最终刷新结果。
 * @param planned 已按原有顺序排列的节点及其命名约束。
 * @param newNodes 本次首次出现的来源节点。
 * @param sourceId 正在刷新的来源。
 * @param hadSourceNodes 是否曾在旧列表中匹配到该来源。
 * @returns 节点列表和实际发生的显示名变化。
 */
export function finishSourceRefreshPlan(
  planned: PlannedSourceNode[], newNodes: ParsedNode[], sourceId: string, hadSourceNodes: boolean,
) {
  if (newNodes.length) {
    let afterSource = planned.length;
    if (hadSourceNodes) {
      const last = planned.findLastIndex(({ node }) => getNodeSourceIds(node).includes(sourceId));
      if (last >= 0) afterSource = last + 1;
    }
    planned = [
      ...planned.slice(0, afterSource),
      ...newNodes.map(node => ({ node, oldName: null, fixedName: false })),
      ...planned.slice(afterSource),
    ];
  }

  const renameMap = new Map<string, string>();
  const usedNames = new Set<string>();
  const nodes = planned.map(({ node }) => node);
  // 管理员固定的名称优先占位，不能因新节点名称撞车而被悄悄改名。
  for (const fixed of [true, false]) {
    for (const [index, { node, oldName, fixedName }] of planned.entries()) {
      if (fixedName !== fixed) continue;
      const name = makeUniqueName(node.name, usedNames);
      usedNames.add(name);
      if (name !== node.name) nodes[index] = { ...node, name };
      if (oldName && oldName !== name) renameMap.set(oldName, name);
    }
  }
  return { nodes, renameMap };
}
