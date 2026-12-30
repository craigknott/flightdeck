const unwrapTypes = new Set([
  'ChainExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

const functionTypes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const containerTypes = new Set(['BlockStatement', 'Program', 'SwitchCase']);
const numericOnlyAssignOps = new Set(['-=', '*=', '/=', '%=', '**=', '|=', '&=', '^=', '<<=', '>>=', '>>>=']);

function unwrapExpr(node) {
  let current = node;
  while (current && unwrapTypes.has(current.type)) {
    current = current.expression;
  }
  return current;
}

function staticPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  const prop = node.property;
  if (!prop) return null;
  if (!node.computed && prop.type === 'Identifier') return prop.name;
  if (node.computed && prop.type === 'Literal' && typeof prop.value === 'string') return prop.value;
  if (
    node.computed &&
    prop.type === 'TemplateLiteral' &&
    prop.expressions.length === 0 &&
    prop.quasis.length === 1
  ) {
    return prop.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function staticKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  const key = prop.key;
  if (!key) return null;
  if (!prop.computed && key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (
    prop.computed &&
    key.type === 'TemplateLiteral' &&
    key.expressions.length === 0 &&
    key.quasis.length === 1
  ) {
    return key.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function resolveVariable(context, idNode) {
  if (!idNode || idNode.type !== 'Identifier') return null;
  let scope = context.sourceCode.getScope(idNode);
  while (scope) {
    const found = scope.set.get(idNode.name);
    if (found) return found;
    scope = scope.upper;
  }
  return null;
}

function isUnshadowedGlobal(context, idNode, name) {
  if (!idNode || idNode.type !== 'Identifier' || idNode.name !== name) return false;
  const variable = resolveVariable(context, idNode);
  return variable === null || variable.defs.length === 0;
}

function extractWriteSource(idNode) {
  const path = [];
  let current = idNode;
  while (current?.parent) {
    const parent = current.parent;
    if (parent.type === 'AssignmentPattern' && parent.left === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'Property' && parent.value === current && parent.parent?.type === 'ObjectPattern') {
      const keyName = staticKeyName(parent);
      if (keyName === null) return null;
      path.unshift(keyName);
      current = parent.parent;
      continue;
    }
    if (parent.type === 'VariableDeclarator' && parent.id === current) {
      if (!parent.init) return null;
      return {
        rootExpr: parent.init,
        path,
        anchor: parent.parent,
        isUnconditionalInBlock: true,
        isPlainAssignment: true,
      };
    }
    if (parent.type === 'AssignmentExpression' && parent.left === current) {
      const isPlainAssignment = parent.operator === '=';
      return {
        rootExpr: parent.right,
        path,
        anchor: parent,
        isUnconditionalInBlock: isPlainAssignment && parent.parent?.type === 'ExpressionStatement',
        isPlainAssignment,
      };
    }
    return null;
  }
  return null;
}

function collectWriteIds(variable) {
  const seen = new Set();
  for (const def of variable.defs) {
    if (
      def.type === 'Variable' &&
      def.node?.type === 'VariableDeclarator' &&
      def.node.init &&
      def.name?.type === 'Identifier'
    ) {
      seen.add(def.name);
    }
  }
  for (const ref of variable.references) {
    if (ref.isWrite() && ref.identifier?.type === 'Identifier') {
      seen.add(ref.identifier);
    }
  }
  return [...seen];
}

function getContainerBody(container) {
  if (!container) return [];
  return container.type === 'SwitchCase' ? container.consequent : container.body;
}

function enclosingFunction(node) {
  let current = node?.parent;
  while (current) {
    if (functionTypes.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

function isAncestor(ancestor, node) {
  let current = node;
  while (current) {
    if (current === ancestor) return true;
    current = current.parent;
  }
  return false;
}

function statementIndexIn(container, node) {
  const body = getContainerBody(container);
  let current = node;
  while (current && current.parent !== container) {
    current = current.parent;
  }
  if (!current) return -1;
  return body.indexOf(current);
}

function isUnconditionalAssignChain(anchor, topExpr) {
  let current = anchor;
  while (current && current !== topExpr) {
    const parent = current.parent;
    if (parent?.type === 'AssignmentExpression' && parent.operator === '=' && parent.right === current) {
      current = parent;
      continue;
    }
    return false;
  }
  return current === topExpr;
}

function findSequenceChain(node) {
  const chain = [];
  let current = node;
  while (current?.parent) {
    const parent = current.parent;
    if (parent.type === 'SequenceExpression') {
      const index = parent.expressions.indexOf(current);
      if (index !== -1) {
        chain.push({ sequence: parent, index });
      }
    }
    if (functionTypes.has(parent.type)) break;
    current = parent;
  }
  return chain;
}

function findContainerChain(node) {
  const chain = [];
  let current = node;
  while (current?.parent) {
    const parent = current.parent;
    if (containerTypes.has(parent.type)) {
      const index = getContainerBody(parent).indexOf(current);
      if (index !== -1) {
        chain.push({ container: parent, statement: current, index });
      }
    }
    if (functionTypes.has(parent.type)) break;
    current = parent;
  }
  return chain;
}

function resolveClassifiedVariable(variable, readNode, classifyWrite, classifyImport, visited, cycleVars) {
  if (!variable) return null;
  if (visited.has(variable)) {
    cycleVars?.add(variable);
    return null;
  }
  const nextVisited = new Set(visited);
  nextVisited.add(variable);

  for (const def of variable.defs) {
    if (def.type === 'ImportBinding') {
      const importedKind = classifyImport(def);
      if (importedKind !== null) return importedKind;
    }
  }

  const writeIds = collectWriteIds(variable);
  const writes = [];
  const nonNullKinds = new Set();
  let firstNonNull = null;
  for (const writeId of writeIds) {
    const source = extractWriteSource(writeId);
    const writeCycles = new Set();
    const kind = source ? classifyWrite(source, writeId, nextVisited, writeCycles) : null;
    for (const cycled of writeCycles) {
      if (cycled !== variable) cycleVars?.add(cycled);
    }
    writes.push({ writeId, source, kind, selfRef: writeCycles.has(variable), unclassified: source === null });
    if (kind !== null) {
      nonNullKinds.add(kind);
      if (firstNonNull === null) firstNonNull = kind;
    }
  }

  if (nonNullKinds.size === 0) return null;
  if (nonNullKinds.size === 1 && writes.every((write) => write.kind !== null)) {
    return firstNonNull;
  }

  const readFn = enclosingFunction(readNode);
  for (const write of writes) {
    const writeFn = enclosingFunction(write.writeId);
    if (writeFn !== null && writeFn !== readFn) {
      return firstNonNull;
    }
  }

  const sequenceChain = findSequenceChain(readNode);
  for (const { sequence, index: readIdx } of sequenceChain) {
    const mapped = [];
    for (const write of writes) {
      const targetNode = write.source?.anchor ?? write.writeId;
      if (!isAncestor(sequence, targetNode)) continue;
      let element = targetNode;
      while (element && element.parent !== sequence) {
        element = element.parent;
      }
      if (!element) continue;
      const eIdx = sequence.expressions.indexOf(element);
      if (eIdx === -1) continue;
      const isDirectUnconditional =
        write.source !== null &&
        write.source.isPlainAssignment &&
        !(write.selfRef && write.kind === null) &&
        isUnconditionalAssignChain(write.source.anchor, unwrapExpr(sequence.expressions[eIdx]));
      mapped.push({
        eIdx,
        isDirectUnconditional,
        kind: write.kind,
        selfRef: write.selfRef,
        unclassified: write.unclassified,
      });
    }

    let lastUncond = null;
    for (const entry of mapped) {
      if (entry.isDirectUnconditional && entry.eIdx < readIdx) {
        if (!lastUncond || entry.eIdx > lastUncond.eIdx) {
          lastUncond = entry;
        }
      }
    }
    if (!lastUncond) continue;

    const hasDangerousInterveningWrite = mapped.some(
      (entry) =>
        entry.eIdx > lastUncond.eIdx &&
        entry.eIdx <= readIdx &&
        (entry.kind !== null || entry.selfRef || entry.unclassified),
    );
    if (!hasDangerousInterveningWrite) {
      return lastUncond.kind;
    }
  }

  const chain = findContainerChain(readNode);
  for (const { container, index: readStmtIdx } of chain) {
    const body = getContainerBody(container);
    const mapped = [];
    for (const write of writes) {
      const targetNode = write.source?.anchor ?? write.writeId;
      if (!isAncestor(container, targetNode)) continue;
      const wStmtIdx = statementIndexIn(container, targetNode);
      if (wStmtIdx === -1) continue;
      const stmtNode = body[wStmtIdx];
      const isDirectUnconditional =
        write.source !== null &&
        write.source.isPlainAssignment &&
        !(write.selfRef && write.kind === null) &&
        (write.source.anchor === stmtNode ||
          (stmtNode?.type === 'ExpressionStatement' &&
            isUnconditionalAssignChain(write.source.anchor, unwrapExpr(stmtNode.expression))));
      mapped.push({
        wStmtIdx,
        isDirectUnconditional,
        kind: write.kind,
        selfRef: write.selfRef,
        unclassified: write.unclassified,
      });
    }

    let lastUncond = null;
    for (const entry of mapped) {
      if (entry.isDirectUnconditional && entry.wStmtIdx < readStmtIdx) {
        if (!lastUncond || entry.wStmtIdx > lastUncond.wStmtIdx) {
          lastUncond = entry;
        }
      }
    }
    if (!lastUncond) continue;

    const hasDangerousInterveningWrite = mapped.some(
      (entry) =>
        entry.wStmtIdx > lastUncond.wStmtIdx &&
        entry.wStmtIdx <= readStmtIdx &&
        (entry.kind !== null || entry.selfRef || entry.unclassified),
    );
    if (!hasDangerousInterveningWrite) {
      return lastUncond.kind;
    }
  }

  return firstNonNull;
}

const forbiddenProcessMethods = new Set([
  'exit',
  'reallyExit',
  'abort',
  'on',
  'once',
  'addListener',
  'prependListener',
  'prependOnceListener',
  'setUncaughtExceptionCaptureCallback',
]);

const processModules = new Set(['node:process', 'process']);
const hostProcessMessage =
  'Do not call process.exit, mutate process.exitCode, or register process-wide handlers outside packages/host/src/cli.ts.';

function stepProcessKind(kind, propName) {
  if (kind === 'global' && propName === 'process') return 'process';
  return null;
}

function classifyProcessImport(def) {
  const decl = def.parent;
  if (!decl || decl.type !== 'ImportDeclaration' || !processModules.has(decl.source.value)) {
    return null;
  }
  const spec = def.node;
  if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
    return 'process';
  }
  if (spec.type === 'ImportSpecifier') {
    const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
    if (imported === 'default') return 'process';
  }
  return null;
}

const noHostProcessControl = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow process termination and process-wide handler registration outside cli.ts.',
    },
    schema: [],
    messages: { forbidden: hostProcessMessage },
  },
  create(context) {
    function classifyProcessWrite(source, writeId, visited, cycleVars) {
      let kind = classifyProcessExpr(source.rootExpr, writeId, visited, cycleVars);
      for (const segment of source.path) {
        kind = stepProcessKind(kind, segment);
        if (kind === null) return null;
      }
      return kind;
    }

    function classifyProcessExpr(expr, readNode, visited = new Set(), cycleVars = new Set()) {
      const target = unwrapExpr(expr);
      if (!target) return null;
      if (target.type === 'Identifier') {
        if (isUnshadowedGlobal(context, target, 'process')) return 'process';
        if (
          isUnshadowedGlobal(context, target, 'globalThis') ||
          isUnshadowedGlobal(context, target, 'global')
        ) {
          return 'global';
        }
        const variable = resolveVariable(context, target);
        return resolveClassifiedVariable(
          variable,
          readNode,
          classifyProcessWrite,
          classifyProcessImport,
          visited,
          cycleVars,
        );
      }
      if (target.type === 'MemberExpression') {
        const prop = staticPropertyName(target);
        if (
          prop === 'process' &&
          classifyProcessExpr(target.object, readNode, visited, cycleVars) === 'global'
        ) {
          return 'process';
        }
        return null;
      }
      if (target.type === 'ConditionalExpression') {
        return (
          classifyProcessExpr(target.consequent, readNode, visited, cycleVars) ??
          classifyProcessExpr(target.alternate, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'LogicalExpression') {
        return (
          classifyProcessExpr(target.left, readNode, visited, cycleVars) ??
          classifyProcessExpr(target.right, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'AssignmentExpression') {
        if (target.operator === '=') {
          return classifyProcessExpr(target.right, readNode, visited, cycleVars);
        }
        return (
          classifyProcessExpr(target.left, readNode, visited, cycleVars) ??
          classifyProcessExpr(target.right, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'SequenceExpression') {
        return classifyProcessExpr(target.expressions.at(-1), readNode, visited, cycleVars);
      }
      return null;
    }

    function isExitCodeTarget(expr, reportNode) {
      const target = unwrapExpr(expr);
      return (
        target?.type === 'MemberExpression' &&
        staticPropertyName(target) === 'exitCode' &&
        classifyProcessExpr(target.object, reportNode) === 'process'
      );
    }

    function checkPatternDestructure(pattern, kind) {
      if (!pattern || kind === null) return;
      if (pattern.type === 'AssignmentPattern') {
        checkPatternDestructure(pattern.left, kind);
        return;
      }
      if (pattern.type === 'ObjectPattern') {
        for (const prop of pattern.properties) {
          if (prop.type !== 'Property') continue;
          const name = staticKeyName(prop);
          if (kind === 'global' && name === 'process') {
            checkPatternDestructure(prop.value, 'process');
          } else if (kind === 'process' && name !== null && forbiddenProcessMethods.has(name)) {
            context.report({ node: prop, messageId: 'forbidden' });
          }
        }
      }
    }

    function checkExitCodeTarget(pattern, reportNode) {
      if (!pattern) return;
      if (isExitCodeTarget(pattern, reportNode)) {
        context.report({ node: reportNode, messageId: 'forbidden' });
        return;
      }
      if (pattern.type === 'ArrayPattern') {
        for (const element of pattern.elements) {
          checkExitCodeTarget(element, reportNode);
        }
      } else if (pattern.type === 'ObjectPattern') {
        for (const prop of pattern.properties) {
          if (prop.type === 'Property') {
            checkExitCodeTarget(prop.value, reportNode);
          } else if (prop.type === 'RestElement') {
            checkExitCodeTarget(prop.argument, reportNode);
          }
        }
      } else if (pattern.type === 'RestElement') {
        checkExitCodeTarget(pattern.argument, reportNode);
      } else if (pattern.type === 'AssignmentPattern') {
        checkExitCodeTarget(pattern.left, reportNode);
      }
    }

    return {
      ImportDeclaration(node) {
        if (!processModules.has(node.source.value)) return;
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportSpecifier') {
            const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            if (typeof imported === 'string' && forbiddenProcessMethods.has(imported)) {
              context.report({ node: spec, messageId: 'forbidden' });
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (!node.init) return;
        checkPatternDestructure(node.id, classifyProcessExpr(node.init, node));
      },
      MemberExpression(node) {
        const name = staticPropertyName(node);
        if (
          name !== null &&
          forbiddenProcessMethods.has(name) &&
          classifyProcessExpr(node.object, node) === 'process'
        ) {
          context.report({ node, messageId: 'forbidden' });
        }
      },
      AssignmentExpression(node) {
        checkExitCodeTarget(node.left, node);
        checkPatternDestructure(node.left, classifyProcessExpr(node.right, node));
      },
      UpdateExpression(node) {
        checkExitCodeTarget(node.argument, node);
      },
      ForInStatement(node) {
        checkExitCodeTarget(node.left, node);
      },
      ForOfStatement(node) {
        checkExitCodeTarget(node.left, node);
      },
    };
  },
};

const noWaitForTimeout = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow waitForTimeout in end-to-end tests.' },
    schema: [],
    messages: {
      forbidden: 'Wait on an observable condition or locator instead of calling waitForTimeout().',
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        if (staticPropertyName(node) === 'waitForTimeout') {
          context.report({ node, messageId: 'forbidden' });
        }
      },
      ObjectPattern(node) {
        for (const prop of node.properties) {
          if (prop.type === 'Property' && staticKeyName(prop) === 'waitForTimeout') {
            context.report({ node: prop, messageId: 'forbidden' });
          }
        }
      },
    };
  },
};

const knownNumberProps = new Map([
  ['NaN', Number.NaN],
  ['POSITIVE_INFINITY', Number.POSITIVE_INFINITY],
  ['NEGATIVE_INFINITY', Number.NEGATIVE_INFINITY],
  ['MAX_VALUE', Number.MAX_VALUE],
  ['MIN_VALUE', Number.MIN_VALUE],
  ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER],
  ['MIN_SAFE_INTEGER', Number.MIN_SAFE_INTEGER],
  ['EPSILON', Number.EPSILON],
]);

const knownGlobalValues = new Map([
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['undefined', undefined],
]);

function isPositiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function stepVitestKind(kind, propName) {
  if (kind === 'vitestNamespace' && propName === 'vi') return 'vi';
  if (kind === 'vi' && propName === 'waitFor') return 'waitFor';
  return null;
}

function classifyVitestImport(def) {
  const decl = def.parent;
  if (!decl || decl.type !== 'ImportDeclaration' || decl.source.value !== 'vitest') {
    return null;
  }
  const spec = def.node;
  if (spec.type === 'ImportNamespaceSpecifier') return 'vitestNamespace';
  if (spec.type === 'ImportSpecifier') {
    const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
    if (imported === 'vi') return 'vi';
  }
  return null;
}

const invalidStaticValue = { known: true, value: Number.NaN, invalid: true };
const cyclicStaticValue = { known: false, cyclic: true };

const requireWaitforTimeout = {
  meta: {
    type: 'problem',
    docs: { description: 'Require an explicit positive timeout on vi.waitFor().' },
    schema: [],
    messages: {
      missing:
        'Pass an explicit positive timeout (e.g. { timeout: 5_000 }) to vi.waitFor() so tests do not rely on the 1000 ms default.',
    },
  },
  create(context) {
    function classifyVitestWrite(source, writeId, visited, cycleVars) {
      let kind = classifyVitestExpr(source.rootExpr, writeId, visited, cycleVars);
      for (const segment of source.path) {
        kind = stepVitestKind(kind, segment);
        if (kind === null) return null;
      }
      return kind;
    }

    function classifyVitestExpr(expr, readNode, visited = new Set(), cycleVars = new Set()) {
      const target = unwrapExpr(expr);
      if (!target) return null;
      if (target.type === 'Identifier') {
        if (isUnshadowedGlobal(context, target, 'vi')) return 'vi';
        const variable = resolveVariable(context, target);
        return resolveClassifiedVariable(
          variable,
          readNode,
          classifyVitestWrite,
          classifyVitestImport,
          visited,
          cycleVars,
        );
      }
      if (target.type === 'MemberExpression') {
        const prop = staticPropertyName(target);
        if (prop === null) return null;
        return stepVitestKind(classifyVitestExpr(target.object, readNode, visited, cycleVars), prop);
      }
      if (target.type === 'ConditionalExpression') {
        return (
          classifyVitestExpr(target.consequent, readNode, visited, cycleVars) ??
          classifyVitestExpr(target.alternate, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'LogicalExpression') {
        return (
          classifyVitestExpr(target.left, readNode, visited, cycleVars) ??
          classifyVitestExpr(target.right, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'AssignmentExpression') {
        if (target.operator === '=') {
          return classifyVitestExpr(target.right, readNode, visited, cycleVars);
        }
        return (
          classifyVitestExpr(target.left, readNode, visited, cycleVars) ??
          classifyVitestExpr(target.right, readNode, visited, cycleVars)
        );
      }
      if (target.type === 'SequenceExpression') {
        return classifyVitestExpr(target.expressions.at(-1), readNode, visited, cycleVars);
      }
      return null;
    }

    function resolveConstInit(target) {
      if (target.type !== 'Identifier') return null;
      const variable = resolveVariable(context, target);
      if (!variable || variable.defs.length !== 1) return null;
      const def = variable.defs[0];
      if (
        def?.type === 'Variable' &&
        def.parent?.kind === 'const' &&
        def.node?.type === 'VariableDeclarator' &&
        def.node.id.type === 'Identifier' &&
        def.node.init
      ) {
        return { variable, init: def.node.init };
      }
      return null;
    }

    function collectConstDeps(expr, deps, visited = new Set()) {
      if (!expr || typeof expr !== 'object') return;
      if (functionTypes.has(expr.type)) return;
      if (expr.type === 'Identifier') {
        const constBinding = resolveConstInit(expr);
        if (constBinding && !visited.has(constBinding.variable)) {
          visited.add(constBinding.variable);
          collectConstDeps(constBinding.init, deps, visited);
          deps.add(constBinding.variable);
        }
        return;
      }
      if (expr.type === 'MemberExpression') {
        collectConstDeps(expr.object, deps, visited);
        if (expr.computed) collectConstDeps(expr.property, deps, visited);
        return;
      }
      if (expr.type === 'Property') {
        if (expr.computed) collectConstDeps(expr.key, deps, visited);
        collectConstDeps(expr.value, deps, visited);
        return;
      }
      for (const key of Object.keys(expr)) {
        if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') {
          continue;
        }
        const child = expr[key];
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item && typeof item === 'object' && typeof item.type === 'string') {
              collectConstDeps(item, deps, visited);
            }
          }
        } else if (child && typeof child === 'object' && typeof child.type === 'string') {
          collectConstDeps(child, deps, visited);
        }
      }
    }

    function findSharedSplitVars(exprA, exprBs, env) {
      const depsA = new Set();
      const depsB = new Set();
      collectConstDeps(exprA, depsA);
      for (const exprB of exprBs) {
        collectConstDeps(exprB, depsB);
      }
      const shared = [];
      for (const variable of depsA) {
        if (depsB.has(variable) && !env?.has(variable)) shared.push(variable);
      }
      return shared;
    }

    const staticCache = new Map();
    const domainCache = new Map();
    const numericVarCache = new Map();
    const envStaticCaches = new WeakMap();
    const envDomainCaches = new WeakMap();
    const envNumericCaches = new WeakMap();
    const checkingNumericVars = new Set();
    const tentativeNumericTrue = new Map();
    const tentativeDomainCache = new Map();
    let activeNumericCycleDeps = null;

    function getCacheForEnv(env, rootCache, envCaches) {
      if (env === null) return rootCache;
      let cache = envCaches.get(env);
      if (!cache) {
        cache = new Map();
        envCaches.set(env, cache);
      }
      return cache;
    }

    function evaluateStaticValue(expr, visited = new Set(), env = null) {
      const target = unwrapExpr(expr);
      if (!target) return { known: false };
      const cache = getCacheForEnv(env, staticCache, envStaticCaches);
      if (cache.has(target)) return cache.get(target);
      const result = computeStaticValue(target, visited, env);
      if (!result.cyclic) cache.set(target, result);
      return result;
    }

    function computeStaticValue(target, visited, env) {
      if (target.type === 'Literal') {
        if (target.bigint !== undefined || typeof target.value === 'bigint') {
          return invalidStaticValue;
        }
        if (target.regex !== undefined) {
          return invalidStaticValue;
        }
        return { known: true, value: target.value };
      }
      if (target.type === 'Identifier') {
        if (knownGlobalValues.has(target.name) && isUnshadowedGlobal(context, target, target.name)) {
          return { known: true, value: knownGlobalValues.get(target.name) };
        }
        const constBinding = resolveConstInit(target);
        if (!constBinding) return { known: false };
        if (env?.has(constBinding.variable)) {
          return { known: true, value: env.get(constBinding.variable) };
        }
        if (visited.has(constBinding.variable)) return cyclicStaticValue;
        const nextVisited = new Set(visited);
        nextVisited.add(constBinding.variable);
        return evaluateStaticValue(constBinding.init, nextVisited, env);
      }
      if (target.type === 'MemberExpression') {
        const name = staticPropertyName(target);
        const owner = unwrapExpr(target.object);
        if (name !== null && isUnshadowedGlobal(context, owner, 'Number') && knownNumberProps.has(name)) {
          return { known: true, value: knownNumberProps.get(name) };
        }
        if (
          name !== null &&
          knownGlobalValues.has(name) &&
          (isUnshadowedGlobal(context, owner, 'globalThis') || isUnshadowedGlobal(context, owner, 'global'))
        ) {
          return { known: true, value: knownGlobalValues.get(name) };
        }
        return { known: false };
      }
      if (target.type === 'UnaryExpression') {
        if (target.operator === 'void') return { known: true, value: undefined };
        if (
          target.operator === '+' ||
          target.operator === '-' ||
          target.operator === '~' ||
          target.operator === '!'
        ) {
          const inner = evaluateStaticValue(target.argument, visited, env);
          if (inner.cyclic) return cyclicStaticValue;
          if (!inner.known) return { known: false };
          if (inner.invalid) return invalidStaticValue;
          try {
            switch (target.operator) {
              case '+':
                return { known: true, value: +inner.value };
              case '-':
                return { known: true, value: -inner.value };
              case '~':
                return { known: true, value: ~inner.value };
              case '!':
                return { known: true, value: !inner.value };
            }
          } catch {
            return invalidStaticValue;
          }
        }
        return { known: false };
      }
      if (target.type === 'BinaryExpression') {
        const left = evaluateStaticValue(target.left, visited, env);
        const right = evaluateStaticValue(target.right, visited, env);
        if (left.cyclic || right.cyclic) return cyclicStaticValue;
        if (left.invalid || right.invalid) return invalidStaticValue;
        if (!left.known || !right.known) return { known: false };
        try {
          switch (target.operator) {
            case '+':
              return { known: true, value: left.value + right.value };
            case '-':
              return { known: true, value: left.value - right.value };
            case '*':
              return { known: true, value: left.value * right.value };
            case '/':
              return { known: true, value: left.value / right.value };
            case '%':
              return { known: true, value: left.value % right.value };
            case '**':
              return { known: true, value: left.value ** right.value };
            case '|':
              return { known: true, value: left.value | right.value };
            case '&':
              return { known: true, value: left.value & right.value };
            case '^':
              return { known: true, value: left.value ^ right.value };
            case '<<':
              return { known: true, value: left.value << right.value };
            case '>>':
              return { known: true, value: left.value >> right.value };
            case '>>>':
              return { known: true, value: left.value >>> right.value };
            case '===':
              return { known: true, value: left.value === right.value };
            case '!==':
              return { known: true, value: left.value !== right.value };
            case '<':
              return { known: true, value: left.value < right.value };
            case '<=':
              return { known: true, value: left.value <= right.value };
            case '>':
              return { known: true, value: left.value > right.value };
            case '>=':
              return { known: true, value: left.value >= right.value };
            default:
              return { known: false };
          }
        } catch {
          return invalidStaticValue;
        }
      }
      if (target.type === 'ConditionalExpression') {
        const test = evaluateStaticValue(target.test, visited, env);
        if (test.cyclic) return cyclicStaticValue;
        if (test.known && !test.invalid) {
          return test.value
            ? evaluateStaticValue(target.consequent, visited, env)
            : evaluateStaticValue(target.alternate, visited, env);
        }
        const consequent = evaluateStaticValue(target.consequent, visited, env);
        const alternate = evaluateStaticValue(target.alternate, visited, env);
        if (consequent.cyclic || alternate.cyclic) return cyclicStaticValue;
        return { known: false };
      }
      if (target.type === 'LogicalExpression') {
        const left = evaluateStaticValue(target.left, visited, env);
        if (left.cyclic) return cyclicStaticValue;
        if (left.invalid) return invalidStaticValue;
        if (left.known) {
          if (target.operator === '??') {
            return left.value !== null && left.value !== undefined
              ? left
              : evaluateStaticValue(target.right, visited, env);
          }
          if (target.operator === '||') {
            return left.value ? left : evaluateStaticValue(target.right, visited, env);
          }
          if (target.operator === '&&') {
            return !left.value ? left : evaluateStaticValue(target.right, visited, env);
          }
        }
        const right = evaluateStaticValue(target.right, visited, env);
        if (right.cyclic) return cyclicStaticValue;
        return { known: false };
      }
      if (target.type === 'SequenceExpression') {
        return evaluateStaticValue(target.expressions.at(-1), visited, env);
      }
      return { known: false };
    }

    const maxDomainValues = 64;
    const maxBinaryPairs = 4096;

    function addDistinctValue(list, value) {
      if (!list.some((existing) => Object.is(existing, value))) {
        list.push(value);
      }
    }

    function computeNumericRange(valueList) {
      if (valueList.length === 0) return null;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      for (const value of valueList) {
        if (typeof value !== 'number' || !Number.isFinite(value)) return null;
        if (value < min) min = value;
        if (value > max) max = value;
      }
      return { min, max };
    }

    function domainFromValues(valueList) {
      let valid = false;
      let nullish = false;
      let falsyOther = false;
      let truthyInvalid = false;
      let maybeNonFinite = false;
      let maybeNaN = false;
      for (const value of valueList) {
        if (value === null || value === undefined) {
          nullish = true;
        } else if (isPositiveFiniteNumber(value)) {
          valid = true;
        } else if (!value) {
          falsyOther = true;
        } else {
          truthyInvalid = true;
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
          maybeNonFinite = true;
          if (Number.isNaN(value)) maybeNaN = true;
        }
      }
      return {
        valid,
        nullish,
        falsyOther,
        truthyInvalid,
        maybeNullish: false,
        maybeFalsy: false,
        cyclic: false,
        dynamic: false,
        maybeNonFinite,
        maybeNaN,
        numeric:
          valueList.length > 0 &&
          valueList.every((value) => typeof value === 'number' || value === null || value === undefined),
        values: valueList.length <= maxDomainValues ? valueList : null,
        range: computeNumericRange(valueList),
      };
    }

    function unionDomain(a, b) {
      let values = null;
      if (a.values && b.values && !a.cyclic && !b.cyclic) {
        const merged = [...a.values];
        for (const value of b.values) {
          addDistinctValue(merged, value);
          if (merged.length > maxDomainValues) break;
        }
        if (merged.length <= maxDomainValues) {
          values = merged;
        }
      }
      const range =
        a.range && b.range && !a.cyclic && !b.cyclic
          ? { min: Math.min(a.range.min, b.range.min), max: Math.max(a.range.max, b.range.max) }
          : null;
      return {
        valid: a.valid || b.valid,
        nullish: a.nullish || b.nullish,
        falsyOther: a.falsyOther || b.falsyOther,
        truthyInvalid: a.truthyInvalid || b.truthyInvalid,
        maybeNullish: a.maybeNullish || b.maybeNullish,
        maybeFalsy: a.maybeFalsy || b.maybeFalsy,
        cyclic: a.cyclic || b.cyclic,
        dynamic: a.dynamic || b.dynamic,
        maybeNonFinite: a.maybeNonFinite || b.maybeNonFinite,
        maybeNaN: a.maybeNaN || b.maybeNaN,
        numeric: a.numeric && b.numeric,
        values,
        range,
      };
    }

    const cyclicDomain = {
      valid: false,
      nullish: false,
      falsyOther: false,
      truthyInvalid: false,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: true,
      dynamic: false,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: false,
      values: null,
      range: null,
    };

    const nullishDomain = {
      valid: false,
      nullish: true,
      falsyOther: false,
      truthyInvalid: false,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: true,
      values: null,
      range: null,
    };

    const truthyInvalidDomain = {
      valid: false,
      nullish: false,
      falsyOther: false,
      truthyInvalid: true,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: false,
      values: null,
      range: null,
    };

    const unknownDomain = {
      valid: true,
      nullish: false,
      falsyOther: false,
      truthyInvalid: false,
      maybeNullish: true,
      maybeFalsy: true,
      cyclic: false,
      dynamic: true,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: false,
      values: null,
      range: null,
    };

    const unknownNumericDomain = {
      ...unknownDomain,
      numeric: true,
    };

    const unprovenStaticDomain = {
      valid: true,
      nullish: true,
      falsyOther: true,
      truthyInvalid: true,
      maybeNullish: true,
      maybeFalsy: true,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: true,
      maybeNaN: true,
      numeric: false,
      values: null,
      range: null,
    };

    const nonFiniteInvalidDomain = {
      valid: false,
      nullish: false,
      falsyOther: true,
      truthyInvalid: true,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: true,
      maybeNaN: true,
      numeric: true,
      values: null,
      range: null,
    };

    const boolDomain = {
      valid: false,
      nullish: false,
      falsyOther: true,
      truthyInvalid: true,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: false,
      values: null,
      range: null,
    };

    const falsyZeroUnknownDomain = {
      valid: false,
      nullish: false,
      falsyOther: true,
      truthyInvalid: false,
      maybeNullish: false,
      maybeFalsy: false,
      cyclic: false,
      dynamic: false,
      maybeNonFinite: false,
      maybeNaN: false,
      numeric: true,
      values: null,
      range: null,
    };

    function isNumericTypeNode(typeNode) {
      if (!typeNode) return false;
      if (
        typeNode.type === 'TSNumberKeyword' ||
        typeNode.type === 'TSUndefinedKeyword' ||
        typeNode.type === 'TSNullKeyword'
      ) {
        return true;
      }
      if (typeNode.type === 'TSParenthesizedType') {
        return isNumericTypeNode(typeNode.typeAnnotation);
      }
      if (typeNode.type === 'TSLiteralType') {
        const lit = typeNode.literal;
        if (lit?.type === 'Literal' && typeof lit.value === 'number') return true;
        if (
          lit?.type === 'UnaryExpression' &&
          (lit.operator === '+' || lit.operator === '-') &&
          lit.argument?.type === 'Literal' &&
          typeof lit.argument.value === 'number'
        ) {
          return true;
        }
        return false;
      }
      if (typeNode.type === 'TSUnionType') {
        return typeNode.types.length > 0 && typeNode.types.every((member) => isNumericTypeNode(member));
      }
      return false;
    }

    function isGuaranteedNumericExpr(target, env) {
      if (target.type !== 'Identifier') return false;
      const variable = resolveVariable(context, target);
      if (!variable || variable.defs.length !== 1) return false;
      const numCache = getCacheForEnv(env, numericVarCache, envNumericCaches);
      if (numCache.has(variable)) return numCache.get(variable);
      if (checkingNumericVars.has(variable)) {
        if (activeNumericCycleDeps) activeNumericCycleDeps.add(variable);
        return true;
      }
      if (tentativeNumericTrue.has(variable)) {
        const entry = tentativeNumericTrue.get(variable);
        if (entry.env === env) {
          if ([...entry.deps].every((dep) => checkingNumericVars.has(dep))) {
            if (activeNumericCycleDeps) {
              for (const dep of entry.deps) activeNumericCycleDeps.add(dep);
            }
            return true;
          }
          tentativeNumericTrue.delete(variable);
        }
      }
      const def = variable.defs[0];
      if (
        def?.type !== 'Parameter' ||
        def.name?.type !== 'Identifier' ||
        !isNumericTypeNode(def.name.typeAnnotation?.typeAnnotation)
      ) {
        numCache.set(variable, false);
        return false;
      }
      checkingNumericVars.add(variable);
      const prevCycleDeps = activeNumericCycleDeps;
      const localCycleDeps = new Set();
      activeNumericCycleDeps = localCycleDeps;
      let result = true;
      try {
        if (def.name.parent?.type === 'AssignmentPattern' && def.name.parent.left === def.name) {
          const defaultDomain = analyzeTimeoutDomain(def.name.parent.right, new Set(), env);
          if (defaultDomain.cyclic || !defaultDomain.numeric) result = false;
        }
        if (result) {
          for (const ref of variable.references) {
            if (!ref.isWrite() || ref.identifier === def.name) continue;
            const parent = ref.identifier.parent;
            if (parent?.type === 'UpdateExpression' && parent.argument === ref.identifier) continue;
            const source = extractWriteSource(ref.identifier);
            if (!source || source.path.length > 0) {
              result = false;
              break;
            }
            if (
              parent?.type === 'AssignmentExpression' &&
              parent.left === ref.identifier &&
              numericOnlyAssignOps.has(parent.operator)
            ) {
              continue;
            }
            const writeDomain = analyzeTimeoutDomain(source.rootExpr, new Set(), env);
            if (writeDomain.cyclic || !writeDomain.numeric) {
              result = false;
              break;
            }
          }
        }
      } finally {
        checkingNumericVars.delete(variable);
        activeNumericCycleDeps = prevCycleDeps;
      }
      localCycleDeps.delete(variable);
      if (!result) {
        numCache.set(variable, false);
        tentativeNumericTrue.delete(variable);
      } else if (localCycleDeps.size === 0) {
        numCache.set(variable, true);
        tentativeNumericTrue.delete(variable);
      } else {
        tentativeNumericTrue.set(variable, { env, deps: new Set(localCycleDeps) });
        if (prevCycleDeps) {
          for (const dep of localCycleDeps) prevCycleDeps.add(dep);
        }
      }
      if (checkingNumericVars.size === 0) {
        tentativeNumericTrue.clear();
        tentativeDomainCache.clear();
      }
      return result;
    }

    function domainFromStatic(evaluated) {
      if (evaluated.cyclic) return cyclicDomain;
      if (evaluated.invalid) return boolDomain;
      return domainFromValues([evaluated.value]);
    }

    function applyUnaryToValues(operator, valueList) {
      const mapped = [];
      try {
        for (const value of valueList) {
          switch (operator) {
            case '+':
              addDistinctValue(mapped, +value);
              break;
            case '-':
              addDistinctValue(mapped, -value);
              break;
            case '~':
              addDistinctValue(mapped, ~value);
              break;
            case '!':
              addDistinctValue(mapped, !value);
              break;
            case 'void':
              addDistinctValue(mapped, undefined);
              break;
            case 'typeof':
              addDistinctValue(mapped, typeof value);
              break;
            default:
              return truthyInvalidDomain;
          }
        }
      } catch {
        return truthyInvalidDomain;
      }
      return domainFromValues(mapped);
    }

    function applyBinaryToValues(operator, leftList, rightList) {
      let valid = false;
      let nullish = false;
      let falsyOther = false;
      let truthyInvalid = false;
      let maybeNonFinite = false;
      let maybeNaN = false;
      let min = Number.POSITIVE_INFINITY;
      let max = Number.NEGATIVE_INFINITY;
      let allFiniteNumbers = true;
      let allNumbers = true;
      let overflowed = false;
      const mapped = [];
      try {
        for (const lv of leftList) {
          for (const rv of rightList) {
            let result;
            switch (operator) {
              case '+':
                result = lv + rv;
                break;
              case '-':
                result = lv - rv;
                break;
              case '*':
                result = lv * rv;
                break;
              case '/':
                result = lv / rv;
                break;
              case '%':
                result = lv % rv;
                break;
              case '**':
                result = lv ** rv;
                break;
              case '|':
                result = lv | rv;
                break;
              case '&':
                result = lv & rv;
                break;
              case '^':
                result = lv ^ rv;
                break;
              case '<<':
                result = lv << rv;
                break;
              case '>>':
                result = lv >> rv;
                break;
              case '>>>':
                result = lv >>> rv;
                break;
              case '===':
                result = lv === rv;
                break;
              case '!==':
                result = lv !== rv;
                break;
              case '<':
                result = lv < rv;
                break;
              case '<=':
                result = lv <= rv;
                break;
              case '>':
                result = lv > rv;
                break;
              case '>=':
                result = lv >= rv;
                break;
              default:
                return unknownDomain;
            }
            if (result === null || result === undefined) {
              nullish = true;
            } else if (isPositiveFiniteNumber(result)) {
              valid = true;
            } else if (!result) {
              falsyOther = true;
            } else {
              truthyInvalid = true;
            }
            if (typeof result !== 'number') {
              allNumbers = false;
            } else if (!Number.isFinite(result)) {
              maybeNonFinite = true;
              if (Number.isNaN(result)) maybeNaN = true;
            }
            if (allFiniteNumbers && typeof result === 'number' && Number.isFinite(result)) {
              if (result < min) min = result;
              if (result > max) max = result;
            } else {
              allFiniteNumbers = false;
            }
            if (!overflowed) {
              addDistinctValue(mapped, result);
              if (mapped.length > maxDomainValues) {
                overflowed = true;
                mapped.length = 0;
              }
            }
          }
        }
      } catch {
        return truthyInvalidDomain;
      }
      return {
        valid,
        nullish,
        falsyOther,
        truthyInvalid,
        maybeNullish: false,
        maybeFalsy: false,
        cyclic: false,
        dynamic: false,
        maybeNonFinite,
        maybeNaN,
        numeric: allNumbers,
        values: overflowed ? null : mapped,
        range: allFiniteNumbers && min <= max ? { min, max } : null,
      };
    }

    function isZeroRange(range) {
      return range !== null && range.min === 0 && range.max === 0;
    }

    function isGuaranteedNaN(domain) {
      return (
        domain.values !== null &&
        domain.values.length === 1 &&
        typeof domain.values[0] === 'number' &&
        Number.isNaN(domain.values[0])
      );
    }

    function intervalBinaryDomain(operator, left, right) {
      if (
        operator === '===' ||
        operator === '!==' ||
        operator === '<' ||
        operator === '<=' ||
        operator === '>' ||
        operator === '>=' ||
        operator === 'instanceof' ||
        operator === 'in'
      ) {
        return boolDomain;
      }
      if (operator === '/' && isZeroRange(right.range)) {
        return nonFiniteInvalidDomain;
      }
      if (operator === '%' && isZeroRange(right.range)) {
        return domainFromValues([Number.NaN]);
      }
      if (operator === '*' && (isZeroRange(left.range) || isZeroRange(right.range))) {
        if (!left.range || !right.range) {
          return left.dynamic || right.dynamic ? falsyZeroUnknownDomain : unprovenStaticDomain;
        }
      }
      if (left.range && right.range) {
        let min;
        let max;
        let supported = true;
        if (operator === '+') {
          min = left.range.min + right.range.min;
          max = left.range.max + right.range.max;
        } else if (operator === '-') {
          min = left.range.min - right.range.max;
          max = left.range.max - right.range.min;
        } else if (operator === '*') {
          const products = [
            left.range.min * right.range.min,
            left.range.min * right.range.max,
            left.range.max * right.range.min,
            left.range.max * right.range.max,
          ];
          min = Math.min(...products);
          max = Math.max(...products);
        } else if (operator === '/' && (right.range.min > 0 || right.range.max < 0)) {
          const quotients = [
            left.range.min / right.range.min,
            left.range.min / right.range.max,
            left.range.max / right.range.min,
            left.range.max / right.range.max,
          ];
          min = Math.min(...quotients);
          max = Math.max(...quotients);
        } else {
          supported = false;
        }
        if (supported) {
          if (!Number.isFinite(min) || !Number.isFinite(max)) {
            return {
              valid: max > 0 && min < Number.POSITIVE_INFINITY,
              nullish: false,
              falsyOther: min <= 0 && max >= 0,
              truthyInvalid: true,
              maybeNullish: false,
              maybeFalsy: false,
              cyclic: false,
              dynamic: false,
              maybeNonFinite: true,
              maybeNaN: false,
              numeric: true,
              values: null,
              range: null,
            };
          }
          return {
            valid: max > 0,
            nullish: false,
            falsyOther: min <= 0 && max >= 0,
            truthyInvalid: min < 0,
            maybeNullish: false,
            maybeFalsy: false,
            cyclic: false,
            dynamic: false,
            maybeNonFinite: false,
            maybeNaN: false,
            numeric: true,
            values: null,
            range: { min, max },
          };
        }
      }
      if (!left.dynamic && !right.dynamic) return unprovenStaticDomain;
      if (
        (operator === '-' || operator === '*' || operator === '/' || operator === '%') &&
        (isGuaranteedNaN(left) || isGuaranteedNaN(right))
      ) {
        return domainFromValues([Number.NaN]);
      }
      if (
        operator === '+' &&
        ((isGuaranteedNaN(left) && right.numeric) || (isGuaranteedNaN(right) && left.numeric))
      ) {
        return domainFromValues([Number.NaN]);
      }
      if (
        (operator === '+' || operator === '-' || operator === '*' || operator === '/') &&
        (left.maybeNonFinite || right.maybeNonFinite)
      ) {
        return unprovenStaticDomain;
      }
      if (operator === '%' && (left.maybeNonFinite || right.maybeNaN)) {
        return unprovenStaticDomain;
      }
      if (
        operator === '-' ||
        operator === '*' ||
        operator === '/' ||
        operator === '%' ||
        operator === '**' ||
        operator === '|' ||
        operator === '&' ||
        operator === '^' ||
        operator === '<<' ||
        operator === '>>' ||
        operator === '>>>' ||
        (operator === '+' && left.numeric && right.numeric)
      ) {
        return unknownNumericDomain;
      }
      return unknownDomain;
    }

    function splitOnSharedVar(target, sharedVar, visited, env) {
      if ((env?.size ?? 0) >= 4) return null;
      if (visited.has(sharedVar)) return cyclicDomain;
      const def = sharedVar.defs[0];
      if (def?.node?.type !== 'VariableDeclarator' || !def.node.init) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(sharedVar);
      const varDomain = analyzeTimeoutDomain(def.node.init, nextVisited, env);
      if (varDomain.cyclic) return cyclicDomain;
      if (
        varDomain.values === null ||
        varDomain.values.length <= 1 ||
        varDomain.values.length > maxDomainValues
      ) {
        return null;
      }
      let combined = null;
      for (const val of varDomain.values) {
        const nextEnv = new Map(env ?? undefined);
        nextEnv.set(sharedVar, val);
        const branch = analyzeTimeoutDomain(target, visited, nextEnv);
        combined = combined ? unionDomain(combined, branch) : branch;
      }
      return combined;
    }

    function trySplitSharedVars(target, sharedVars, visited, env) {
      for (const sharedVar of sharedVars) {
        const split = splitOnSharedVar(target, sharedVar, visited, env);
        if (split) return split;
      }
      return null;
    }

    function analyzeTimeoutDomain(expr, visited = new Set(), env = null) {
      const target = unwrapExpr(expr);
      if (!target) return nullishDomain;
      const dCache = getCacheForEnv(env, domainCache, envDomainCaches);
      if (dCache.has(target)) return dCache.get(target);
      if (checkingNumericVars.size === 0) {
        const result = computeTimeoutDomain(target, visited, env);
        if (!result.cyclic) dCache.set(target, result);
        return result;
      }
      const entry = tentativeDomainCache.get(target);
      if (entry && entry.env === env && [...entry.deps].every((dep) => checkingNumericVars.has(dep))) {
        if (activeNumericCycleDeps) {
          for (const dep of entry.deps) activeNumericCycleDeps.add(dep);
        }
        return entry.result;
      }
      const prevDeps = activeNumericCycleDeps;
      const subDeps = new Set();
      activeNumericCycleDeps = subDeps;
      let result;
      try {
        result = computeTimeoutDomain(target, visited, env);
      } finally {
        activeNumericCycleDeps = prevDeps;
      }
      if (prevDeps) {
        for (const dep of subDeps) prevDeps.add(dep);
      }
      if (!result.cyclic) {
        if (subDeps.size === 0) dCache.set(target, result);
        else tentativeDomainCache.set(target, { env, deps: subDeps, result });
      }
      return result;
    }

    function computeTimeoutDomain(target, visited, env) {
      const evaluated = evaluateStaticValue(target, visited, env);
      if (evaluated.cyclic || evaluated.known) return domainFromStatic(evaluated);
      const constBinding = resolveConstInit(target);
      if (constBinding) {
        if (visited.has(constBinding.variable)) return cyclicDomain;
        const nextVisited = new Set(visited);
        nextVisited.add(constBinding.variable);
        return analyzeTimeoutDomain(constBinding.init, nextVisited, env);
      }
      if (target.type === 'ConditionalExpression') {
        const testEval = evaluateStaticValue(target.test, visited, env);
        if (testEval.cyclic) return cyclicDomain;
        if (testEval.known && !testEval.invalid) {
          return testEval.value
            ? analyzeTimeoutDomain(target.consequent, visited, env)
            : analyzeTimeoutDomain(target.alternate, visited, env);
        }
        const testDomain = analyzeTimeoutDomain(target.test, visited, env);
        if (testDomain.cyclic) return cyclicDomain;
        if (!testDomain.dynamic) {
          if (testDomain.values !== null && testDomain.values.length > 0) {
            if (testDomain.values.every((value) => value)) {
              return analyzeTimeoutDomain(target.consequent, visited, env);
            }
            if (testDomain.values.every((value) => !value)) {
              return analyzeTimeoutDomain(target.alternate, visited, env);
            }
          } else if (testDomain.range !== null) {
            if (testDomain.range.min > 0 || testDomain.range.max < 0) {
              return analyzeTimeoutDomain(target.consequent, visited, env);
            }
            if (testDomain.range.min === 0 && testDomain.range.max === 0) {
              return analyzeTimeoutDomain(target.alternate, visited, env);
            }
          } else if (
            !testDomain.valid &&
            !testDomain.truthyInvalid &&
            (testDomain.nullish || testDomain.falsyOther || testDomain.maybeNullish || testDomain.maybeFalsy)
          ) {
            return analyzeTimeoutDomain(target.alternate, visited, env);
          }
        }
        const sharedVars = findSharedSplitVars(target.test, [target.consequent, target.alternate], env);
        const split = trySplitSharedVars(target, sharedVars, visited, env);
        if (split) return split;
        return unionDomain(
          analyzeTimeoutDomain(target.consequent, visited, env),
          analyzeTimeoutDomain(target.alternate, visited, env),
        );
      }
      if (target.type === 'LogicalExpression') {
        const sharedVars = findSharedSplitVars(target.left, [target.right], env);
        const split = trySplitSharedVars(target, sharedVars, visited, env);
        if (split) return split;
        const left = analyzeTimeoutDomain(target.left, visited, env);
        if (left.cyclic) return cyclicDomain;
        if (left.values !== null) {
          if (target.operator === '??') {
            const kept = [];
            for (const value of left.values) {
              if (value !== null && value !== undefined) kept.push(value);
            }
            const hasNullish = kept.length < left.values.length;
            if (!hasNullish) return domainFromValues(kept);
            if (kept.length === 0) return analyzeTimeoutDomain(target.right, visited, env);
            return unionDomain(domainFromValues(kept), analyzeTimeoutDomain(target.right, visited, env));
          }
          if (target.operator === '||') {
            const kept = [];
            for (const value of left.values) {
              if (value) kept.push(value);
            }
            const hasFalsy = kept.length < left.values.length;
            if (!hasFalsy) return domainFromValues(kept);
            if (kept.length === 0) return analyzeTimeoutDomain(target.right, visited, env);
            return unionDomain(domainFromValues(kept), analyzeTimeoutDomain(target.right, visited, env));
          }
          if (target.operator === '&&') {
            const shortList = [];
            for (const value of left.values) {
              if (!value) shortList.push(value);
            }
            const hasTruthy = shortList.length < left.values.length;
            if (!hasTruthy) return domainFromValues(shortList);
            if (shortList.length === 0) return analyzeTimeoutDomain(target.right, visited, env);
            return unionDomain(domainFromValues(shortList), analyzeTimeoutDomain(target.right, visited, env));
          }
        }
        if (target.operator === '??') {
          const kept = {
            valid: left.valid,
            nullish: false,
            falsyOther: left.falsyOther,
            truthyInvalid: left.truthyInvalid,
            maybeNullish: false,
            maybeFalsy: left.maybeFalsy,
            cyclic: false,
            dynamic: left.dynamic,
            maybeNonFinite: left.maybeNonFinite,
            maybeNaN: left.maybeNaN,
            numeric: left.numeric,
            values: null,
            range: left.range,
          };
          const canKeep = left.valid || left.falsyOther || left.truthyInvalid || left.maybeFalsy;
          const canFallback = left.nullish || left.maybeNullish;
          if (!canFallback) return kept;
          if (!canKeep) return analyzeTimeoutDomain(target.right, visited, env);
          return unionDomain(kept, analyzeTimeoutDomain(target.right, visited, env));
        }
        if (target.operator === '||') {
          const kept = {
            valid: left.valid,
            nullish: false,
            falsyOther: false,
            truthyInvalid: left.truthyInvalid,
            maybeNullish: false,
            maybeFalsy: false,
            cyclic: false,
            dynamic: left.dynamic,
            maybeNonFinite: left.maybeNonFinite && left.truthyInvalid,
            maybeNaN: false,
            numeric: left.numeric,
            values: null,
            range:
              left.falsyOther || left.nullish || left.maybeNullish || left.maybeFalsy ? null : left.range,
          };
          const canKeep = left.valid || left.truthyInvalid;
          const canFallback = left.nullish || left.falsyOther || left.maybeNullish || left.maybeFalsy;
          if (!canFallback) return kept;
          if (!canKeep) return analyzeTimeoutDomain(target.right, visited, env);
          return unionDomain(kept, analyzeTimeoutDomain(target.right, visited, env));
        }
        if (target.operator === '&&') {
          const shortCircuit = {
            valid: false,
            nullish: left.nullish,
            falsyOther: left.falsyOther || left.maybeNullish || left.maybeFalsy,
            truthyInvalid: false,
            maybeNullish: left.maybeNullish,
            maybeFalsy: false,
            cyclic: false,
            dynamic: false,
            maybeNonFinite: left.maybeNaN,
            maybeNaN: left.maybeNaN,
            numeric: left.numeric,
            values: null,
            range: null,
          };
          const canShortCircuit = left.nullish || left.falsyOther || left.maybeNullish || left.maybeFalsy;
          const canContinue = left.valid || left.truthyInvalid;
          if (!canContinue) return shortCircuit;
          if (!canShortCircuit) return analyzeTimeoutDomain(target.right, visited, env);
          return unionDomain(shortCircuit, analyzeTimeoutDomain(target.right, visited, env));
        }
      }
      if (target.type === 'UnaryExpression') {
        const arg = analyzeTimeoutDomain(target.argument, visited, env);
        if (arg.cyclic) return cyclicDomain;
        if (arg.values !== null && target.operator !== 'delete') {
          return applyUnaryToValues(target.operator, arg.values);
        }
        if (target.operator === '+') {
          if (arg.range !== null) {
            return {
              valid: arg.range.max > 0,
              nullish: false,
              falsyOther: arg.range.min <= 0 && arg.range.max >= 0,
              truthyInvalid: arg.range.min < 0,
              maybeNullish: false,
              maybeFalsy: false,
              cyclic: false,
              dynamic: false,
              maybeNonFinite: false,
              maybeNaN: false,
              numeric: true,
              values: null,
              range: arg.range,
            };
          }
          return {
            valid: arg.valid,
            nullish: false,
            falsyOther: arg.nullish || arg.falsyOther || arg.truthyInvalid,
            truthyInvalid: arg.truthyInvalid,
            maybeNullish: false,
            maybeFalsy: arg.maybeNullish || arg.maybeFalsy || arg.dynamic,
            cyclic: false,
            dynamic: arg.dynamic,
            maybeNonFinite: arg.maybeNonFinite,
            maybeNaN: arg.maybeNaN,
            numeric: true,
            values: null,
            range: null,
          };
        }
        if (target.operator === '-') {
          if (arg.range !== null) {
            const min = -arg.range.max;
            const max = -arg.range.min;
            return {
              valid: max > 0,
              nullish: false,
              falsyOther: min <= 0 && max >= 0,
              truthyInvalid: min < 0,
              maybeNullish: false,
              maybeFalsy: false,
              cyclic: false,
              dynamic: false,
              maybeNonFinite: false,
              maybeNaN: false,
              numeric: true,
              values: null,
              range: { min, max },
            };
          }
          return {
            valid: false,
            nullish: false,
            falsyOther:
              arg.nullish || arg.falsyOther || arg.truthyInvalid || arg.maybeNullish || arg.maybeFalsy,
            truthyInvalid: arg.valid || arg.truthyInvalid || arg.maybeNullish || arg.maybeFalsy,
            maybeNullish: false,
            maybeFalsy: false,
            cyclic: false,
            dynamic: false,
            maybeNonFinite: arg.maybeNonFinite,
            maybeNaN: arg.maybeNaN,
            numeric: true,
            values: null,
            range: null,
          };
        }
        if (target.operator === '~' || target.operator === 'delete') {
          return boolDomain;
        }
        if (target.operator === '!') {
          return {
            valid: false,
            nullish: false,
            falsyOther: arg.valid || arg.truthyInvalid || arg.maybeNullish || arg.maybeFalsy,
            truthyInvalid: arg.nullish || arg.falsyOther || arg.maybeNullish || arg.maybeFalsy,
            maybeNullish: false,
            maybeFalsy: false,
            cyclic: false,
            dynamic: false,
            maybeNonFinite: false,
            maybeNaN: false,
            numeric: false,
            values: null,
            range: null,
          };
        }
        return truthyInvalidDomain;
      }
      if (target.type === 'BinaryExpression') {
        const sharedVars = findSharedSplitVars(target.left, [target.right], env);
        const split = trySplitSharedVars(target, sharedVars, visited, env);
        if (split) return split;
        const left = analyzeTimeoutDomain(target.left, visited, env);
        const right = analyzeTimeoutDomain(target.right, visited, env);
        if (left.cyclic || right.cyclic) return cyclicDomain;
        if (
          left.values !== null &&
          right.values !== null &&
          left.values.length * right.values.length <= maxBinaryPairs
        ) {
          return applyBinaryToValues(target.operator, left.values, right.values);
        }
        return intervalBinaryDomain(target.operator, left, right);
      }
      if (target.type === 'SequenceExpression') {
        return analyzeTimeoutDomain(target.expressions.at(-1), visited, env);
      }
      return isGuaranteedNumericExpr(target, env) ? unknownNumericDomain : unknownDomain;
    }

    function isValidTimeoutValue(expr) {
      const domain = analyzeTimeoutDomain(expr);
      return domain.valid && !domain.nullish && !domain.falsyOther && !domain.truthyInvalid && !domain.cyclic;
    }

    function hasExplicitTimeoutArg(arg) {
      if (!arg || arg.type === 'SpreadElement') return false;
      const target = unwrapExpr(arg);
      if (!target) return false;
      if (target.type === 'ObjectExpression') {
        let valid = false;
        for (const prop of target.properties) {
          if (prop.type === 'SpreadElement') {
            valid = false;
          } else if (prop.type === 'Property' && prop.kind === 'init' && staticKeyName(prop) === 'timeout') {
            valid = isValidTimeoutValue(prop.value);
          }
        }
        return valid;
      }
      const evaluated = evaluateStaticValue(target);
      return evaluated.known && !evaluated.invalid && isPositiveFiniteNumber(evaluated.value);
    }

    return {
      CallExpression(node) {
        if (
          classifyVitestExpr(node.callee, node) === 'waitFor' &&
          !hasExplicitTimeoutArg(node.arguments[1])
        ) {
          context.report({ node, messageId: 'missing' });
        }
      },
    };
  },
};

export default {
  noHostProcessControl,
  noWaitForTimeout,
  requireWaitforTimeout,
};
