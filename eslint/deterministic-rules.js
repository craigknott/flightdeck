const unwrapTypes = new Set([
  'ChainExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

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

function resolveDeclaredOrScope(context, idNode, declaredVars) {
  if (declaredVars) {
    for (const variable of declaredVars) {
      if (variable.defs.some((def) => def.name === idNode)) {
        return variable;
      }
    }
  }
  return resolveVariable(context, idNode);
}

function isUnshadowedGlobal(context, idNode, name) {
  if (!idNode || idNode.type !== 'Identifier' || idNode.name !== name) return false;
  const variable = resolveVariable(context, idNode);
  return variable === null || variable.defs.length === 0;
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
    const processVars = new Set();
    const globalVars = new Set();

    function isGlobalObj(expr) {
      const target = unwrapExpr(expr);
      if (!target || target.type !== 'Identifier') return false;
      const variable = resolveVariable(context, target);
      if (variable && globalVars.has(variable)) return true;
      return (
        isUnshadowedGlobal(context, target, 'globalThis') || isUnshadowedGlobal(context, target, 'global')
      );
    }

    function isProcessExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);
        if (variable && processVars.has(variable)) return true;
        return isUnshadowedGlobal(context, target, 'process');
      }
      return (
        target.type === 'MemberExpression' &&
        staticPropertyName(target) === 'process' &&
        isGlobalObj(target.object)
      );
    }

    function isExitCodeTarget(expr) {
      const target = unwrapExpr(expr);
      return (
        target?.type === 'MemberExpression' &&
        isProcessExpr(target.object) &&
        staticPropertyName(target) === 'exitCode'
      );
    }

    function bindProcessPattern(pattern, kind, declaredVars) {
      if (!pattern) return;
      if (pattern.type === 'AssignmentPattern') {
        bindProcessPattern(pattern.left, kind, declaredVars);
        return;
      }
      if (pattern.type === 'Identifier') {
        const variable = resolveDeclaredOrScope(context, pattern, declaredVars);
        if (!variable) return;
        if (kind === 'global') globalVars.add(variable);
        else processVars.add(variable);
        return;
      }
      if (pattern.type === 'ObjectPattern') {
        for (const prop of pattern.properties) {
          if (prop.type !== 'Property') continue;
          const name = staticKeyName(prop);
          if (kind === 'global' && name === 'process') {
            bindProcessPattern(prop.value, 'process', declaredVars);
          } else if (kind === 'process' && name !== null && forbiddenProcessMethods.has(name)) {
            context.report({ node: prop, messageId: 'forbidden' });
          }
        }
      }
    }

    function checkExitCodeTarget(pattern, reportNode) {
      if (!pattern) return;
      if (isExitCodeTarget(pattern)) {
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
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
            for (const variable of context.sourceCode.getDeclaredVariables(spec)) {
              processVars.add(variable);
            }
          } else if (spec.type === 'ImportSpecifier') {
            const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            if (imported === 'default') {
              for (const variable of context.sourceCode.getDeclaredVariables(spec)) {
                processVars.add(variable);
              }
            } else if (typeof imported === 'string' && forbiddenProcessMethods.has(imported)) {
              context.report({ node: spec, messageId: 'forbidden' });
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (!node.init) return;
        const declared = context.sourceCode.getDeclaredVariables(node);
        if (isProcessExpr(node.init)) {
          bindProcessPattern(node.id, 'process', declared);
        } else if (isGlobalObj(node.init)) {
          bindProcessPattern(node.id, 'global', declared);
        }
      },
      MemberExpression(node) {
        const name = staticPropertyName(node);
        if (name !== null && forbiddenProcessMethods.has(name) && isProcessExpr(node.object)) {
          context.report({ node, messageId: 'forbidden' });
        }
      },
      AssignmentExpression(node) {
        checkExitCodeTarget(node.left, node);
        if (isProcessExpr(node.right)) {
          bindProcessPattern(node.left, 'process', null);
        } else if (isGlobalObj(node.right)) {
          bindProcessPattern(node.left, 'global', null);
        }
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
    const viVars = new Set();
    const vitestNamespaceVars = new Set();
    const waitForVars = new Set();

    function isVitestNamespaceExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target || target.type !== 'Identifier') return false;
      const variable = resolveVariable(context, target);
      return variable !== null && vitestNamespaceVars.has(variable);
    }

    function isViExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);
        if (variable && viVars.has(variable)) return true;
        return isUnshadowedGlobal(context, target, 'vi');
      }
      return (
        target.type === 'MemberExpression' &&
        staticPropertyName(target) === 'vi' &&
        isVitestNamespaceExpr(target.object)
      );
    }

    function isWaitForExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);
        return variable !== null && waitForVars.has(variable);
      }
      return (
        target.type === 'MemberExpression' &&
        staticPropertyName(target) === 'waitFor' &&
        isViExpr(target.object)
      );
    }

    function bindVitestPattern(pattern, kind, declaredVars) {
      if (!pattern) return;
      if (pattern.type === 'AssignmentPattern') {
        bindVitestPattern(pattern.left, kind, declaredVars);
        return;
      }
      if (pattern.type === 'Identifier') {
        const variable = resolveDeclaredOrScope(context, pattern, declaredVars);
        if (!variable) return;
        if (kind === 'vitestNamespace') vitestNamespaceVars.add(variable);
        else if (kind === 'vi') viVars.add(variable);
        else waitForVars.add(variable);
        return;
      }
      if (pattern.type === 'ObjectPattern') {
        for (const prop of pattern.properties) {
          if (prop.type !== 'Property') continue;
          const name = staticKeyName(prop);
          if (kind === 'vitestNamespace' && name === 'vi') {
            bindVitestPattern(prop.value, 'vi', declaredVars);
          } else if (kind === 'vi' && name === 'waitFor') {
            bindVitestPattern(prop.value, 'waitFor', declaredVars);
          }
        }
      }
    }

    function evaluateStaticValue(expr, visited = new Set()) {
      const target = unwrapExpr(expr);
      if (!target) return { known: false };
      if (target.type === 'Literal') {
        return { known: true, value: target.value };
      }
      if (target.type === 'Identifier') {
        if (knownGlobalValues.has(target.name) && isUnshadowedGlobal(context, target, target.name)) {
          return { known: true, value: knownGlobalValues.get(target.name) };
        }
        const variable = resolveVariable(context, target);
        if (!variable || visited.has(variable) || variable.defs.length !== 1) return { known: false };
        const def = variable.defs[0];
        if (
          def?.type === 'Variable' &&
          def.parent?.kind === 'const' &&
          def.node?.type === 'VariableDeclarator' &&
          def.node.id.type === 'Identifier' &&
          def.node.init
        ) {
          const nextVisited = new Set(visited);
          nextVisited.add(variable);
          return evaluateStaticValue(def.node.init, nextVisited);
        }
        return { known: false };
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
          const inner = evaluateStaticValue(target.argument, visited);
          if (!inner.known) return { known: false };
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
        }
        return { known: false };
      }
      if (target.type === 'BinaryExpression') {
        const left = evaluateStaticValue(target.left, visited);
        const right = evaluateStaticValue(target.right, visited);
        if (!left.known || !right.known) return { known: false };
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
          default:
            return { known: false };
        }
      }
      if (target.type === 'SequenceExpression') {
        return evaluateStaticValue(target.expressions.at(-1), visited);
      }
      return { known: false };
    }

    function isValidTimeoutValue(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      const evaluated = evaluateStaticValue(target);
      if (evaluated.known) return isPositiveFiniteNumber(evaluated.value);
      if (target.type === 'ConditionalExpression') {
        return isValidTimeoutValue(target.consequent) && isValidTimeoutValue(target.alternate);
      }
      if (target.type === 'UnaryExpression') {
        return target.operator === '+' ? isValidTimeoutValue(target.argument) : false;
      }
      if (target.type === 'SequenceExpression') {
        return isValidTimeoutValue(target.expressions.at(-1));
      }
      return true;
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
      return evaluated.known && isPositiveFiniteNumber(evaluated.value);
    }

    return {
      ImportDeclaration(node) {
        if (node.source.value !== 'vitest') return;
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportNamespaceSpecifier') {
            for (const variable of context.sourceCode.getDeclaredVariables(spec)) {
              vitestNamespaceVars.add(variable);
            }
          } else if (spec.type === 'ImportSpecifier') {
            const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value;
            if (imported === 'vi') {
              for (const variable of context.sourceCode.getDeclaredVariables(spec)) {
                viVars.add(variable);
              }
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (!node.init) return;
        const declared = context.sourceCode.getDeclaredVariables(node);
        if (isWaitForExpr(node.init)) {
          bindVitestPattern(node.id, 'waitFor', declared);
        } else if (isViExpr(node.init)) {
          bindVitestPattern(node.id, 'vi', declared);
        } else if (isVitestNamespaceExpr(node.init)) {
          bindVitestPattern(node.id, 'vitestNamespace', declared);
        }
      },
      AssignmentExpression(node) {
        if (isWaitForExpr(node.right)) {
          bindVitestPattern(node.left, 'waitFor', null);
        } else if (isViExpr(node.right)) {
          bindVitestPattern(node.left, 'vi', null);
        } else if (isVitestNamespaceExpr(node.right)) {
          bindVitestPattern(node.left, 'vitestNamespace', null);
        }
      },
      CallExpression(node) {
        if (isWaitForExpr(node.callee) && !hasExplicitTimeoutArg(node.arguments[1])) {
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
