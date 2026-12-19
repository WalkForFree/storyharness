export interface DagNodeInput<T> {
  id: string;
  after: string[];
  before: string[];
  parallelWith?: string[];
  divergedFrom?: string[];
  data: T;
}

export interface MissingDagRef {
  nodeId: string;
  relation: 'after' | 'before' | 'parallel_with' | 'diverged_from';
  targetId: string;
}

export type TopoSortResult<T> =
  | {
      ok: true;
      sorted: T[];
      missingRefs: MissingDagRef[];
    }
  | {
      ok: false;
      cycle: string[];
      missingRefs: MissingDagRef[];
    };

/**
 * Deterministic topological sort over causal DAG edges (after / before / diverged_from).
 * Preserves input (reading/declaration) order as tie-breaker via Kahn's algorithm.
 * Detects exact cycles and missing node references.
 */
export function toposortDag<T>(nodes: DagNodeInput<T>[]): TopoSortResult<T> {
  const indexById = new Map<string, number>();
  for (let i = 0; i < nodes.length; i++) {
    indexById.set(nodes[i]!.id, i);
  }

  const adj = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const node of nodes) {
    adj.set(node.id, new Set());
    inDegree.set(node.id, 0);
  }

  const missingRefs: MissingDagRef[] = [];

  const addEdge = (from: string, to: string) => {
    if (from === to) {
      // Self-loop edge
      const neighbors = adj.get(from)!;
      if (!neighbors.has(to)) {
        neighbors.add(to);
        inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
      }
      return;
    }
    const neighbors = adj.get(from)!;
    if (!neighbors.has(to)) {
      neighbors.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  };

  for (const node of nodes) {
    for (const target of node.after) {
      if (!indexById.has(target)) {
        missingRefs.push({ nodeId: node.id, relation: 'after', targetId: target });
      } else {
        addEdge(target, node.id);
      }
    }
    for (const target of node.divergedFrom ?? []) {
      if (!indexById.has(target)) {
        missingRefs.push({ nodeId: node.id, relation: 'diverged_from', targetId: target });
      } else {
        addEdge(target, node.id);
      }
    }
    for (const target of node.before) {
      if (!indexById.has(target)) {
        missingRefs.push({ nodeId: node.id, relation: 'before', targetId: target });
      } else {
        addEdge(node.id, target);
      }
    }
    for (const target of node.parallelWith ?? []) {
      if (!indexById.has(target)) {
        missingRefs.push({ nodeId: node.id, relation: 'parallel_with', targetId: target });
      }
    }
  }

  // Available nodes sorted by original reading/declaration order
  const available: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      available.push(node.id);
    }
  }
  available.sort((a, b) => indexById.get(a)! - indexById.get(b)!);

  const sortedIds: string[] = [];
  while (available.length > 0) {
    const current = available.shift()!;
    sortedIds.push(current);

    const neighbors = Array.from(adj.get(current) ?? []);
    let pushed = false;
    for (const next of neighbors) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        available.push(next);
        pushed = true;
      }
    }
    if (pushed) {
      available.sort((a, b) => indexById.get(a)! - indexById.get(b)!);
    }
  }

  if (sortedIds.length < nodes.length) {
    const visitedSet = new Set(sortedIds);
    const remainingIds = nodes.map((n) => n.id).filter((id) => !visitedSet.has(id));
    const cycle = findCycle(remainingIds, adj);
    return {
      ok: false,
      cycle,
      missingRefs,
    };
  }

  return {
    ok: true,
    sorted: sortedIds.map((id) => nodes[indexById.get(id)!]!.data),
    missingRefs,
  };
}

function findCycle(remainingIds: string[], adj: Map<string, Set<string>>): string[] {
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const parent = new Map<string, string>();
  const remainingSet = new Set(remainingIds);

  for (const startId of remainingIds) {
    if ((state.get(startId) ?? 0) !== 0) continue;

    const stack: Array<{ id: string; iter: Iterator<string> }> = [];
    state.set(startId, 1);
    const getNeighbors = (id: string) =>
      Array.from(adj.get(id) ?? []).filter((n) => remainingSet.has(n));
    stack.push({ id: startId, iter: getNeighbors(startId).values() });

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const next = top.iter.next();
      if (next.done) {
        state.set(top.id, 2);
        stack.pop();
        continue;
      }
      const neighbor = next.value;
      const neighborState = state.get(neighbor) ?? 0;
      if (neighborState === 1) {
        // Cycle found: reconstruct from neighbor -> ... -> top.id -> neighbor
        const cycle: string[] = [neighbor];
        let cur: string | undefined = top.id;
        while (cur && cur !== neighbor) {
          cycle.push(cur);
          cur = parent.get(cur);
        }
        cycle.push(neighbor);
        cycle.reverse();
        return cycle;
      }
      if (neighborState === 0) {
        parent.set(neighbor, top.id);
        state.set(neighbor, 1);
        stack.push({ id: neighbor, iter: getNeighbors(neighbor).values() });
      }
    }
  }

  return remainingIds;
}
