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

function staticNameFromNode(node, computed) {
  if (!node) return null;
  if (!computed && node.type === 'Identifier') return node.name;
  if (computed && node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (
    computed &&
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function staticPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  return staticNameFromNode(node.property, node.computed);
}

function staticKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null;
  return staticNameFromNode(prop.key, prop.computed);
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

const forbiddenProcessMembers = new Set([...forbiddenProcessMethods, 'exitCode']);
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

    function isProcessExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);
        if (variable && processVars.has(variable)) return true;
        return isUnshadowedGlobal(context, target, 'process');
      }
      if (target.type === 'MemberExpression' && staticPropertyName(target) === 'process') {
        const owner = unwrapExpr(target.object);
        return (
          isUnshadowedGlobal(context, owner, 'globalThis') || isUnshadowedGlobal(context, owner, 'global')
        );
      }
      return false;
    }

    function isExitCodeTarget(expr) {
      const target = unwrapExpr(expr);
      return (
        target?.type === 'MemberExpression' &&
        isProcessExpr(target.object) &&
        staticPropertyName(target) === 'exitCode'
      );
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
            if (typeof imported === 'string' && forbiddenProcessMembers.has(imported)) {
              context.report({ node: spec, messageId: 'forbidden' });
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (!node.init || !isProcessExpr(node.init)) return;
        if (node.id.type === 'Identifier') {
          for (const variable of context.sourceCode.getDeclaredVariables(node)) {
            processVars.add(variable);
          }
        } else if (node.id.type === 'ObjectPattern') {
          for (const prop of node.id.properties) {
            if (prop.type === 'Property') {
              const name = staticKeyName(prop);
              if (name !== null && forbiddenProcessMembers.has(name)) {
                context.report({ node: prop, messageId: 'forbidden' });
              }
            }
          }
        }
      },
      MemberExpression(node) {
        const name = staticPropertyName(node);
        if (name !== null && forbiddenProcessMethods.has(name) && isProcessExpr(node.object)) {
          context.report({ node, messageId: 'forbidden' });
        }
      },
      AssignmentExpression(node) {
        if (isExitCodeTarget(node.left)) {
          context.report({ node, messageId: 'forbidden' });
        }
      },
      UpdateExpression(node) {
        if (isExitCodeTarget(node.argument)) {
          context.report({ node, messageId: 'forbidden' });
        }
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

    function isViExpr(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Identifier') {
        const variable = resolveVariable(context, target);
        if (variable && viVars.has(variable)) return true;
        return isUnshadowedGlobal(context, target, 'vi');
      }
      if (target.type === 'MemberExpression' && staticPropertyName(target) === 'vi') {
        const owner = unwrapExpr(target.object);
        const variable = resolveVariable(context, owner);
        return variable !== null && vitestNamespaceVars.has(variable);
      }
      return false;
    }

    function isValidTimeoutValue(expr) {
      const target = unwrapExpr(expr);
      if (!target) return false;
      if (target.type === 'Literal') {
        return typeof target.value === 'number' && Number.isFinite(target.value) && target.value > 0;
      }
      if (target.type === 'Identifier') {
        return target.name !== 'undefined' && target.name !== 'NaN' && target.name !== 'Infinity';
      }
      if (target.type === 'UnaryExpression') {
        if (target.operator === '+') return isValidTimeoutValue(target.argument);
        return false;
      }
      return true;
    }

    function hasExplicitTimeoutArg(arg) {
      if (!arg || arg.type === 'SpreadElement') return false;
      const target = unwrapExpr(arg);
      if (!target) return false;
      if (target.type === 'Literal') {
        return typeof target.value === 'number' && Number.isFinite(target.value) && target.value > 0;
      }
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
      return false;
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
        if (isViExpr(node.init)) {
          if (node.id.type === 'Identifier') {
            for (const variable of context.sourceCode.getDeclaredVariables(node)) {
              viVars.add(variable);
            }
          } else if (node.id.type === 'ObjectPattern') {
            const declared = context.sourceCode.getDeclaredVariables(node);
            for (const prop of node.id.properties) {
              if (
                prop.type === 'Property' &&
                staticKeyName(prop) === 'waitFor' &&
                prop.value.type === 'Identifier'
              ) {
                for (const variable of declared) {
                  if (variable.name === prop.value.name) {
                    waitForVars.add(variable);
                  }
                }
              }
            }
          }
          return;
        }
        const init = unwrapExpr(node.init);
        if (
          init?.type === 'MemberExpression' &&
          isViExpr(init.object) &&
          staticPropertyName(init) === 'waitFor' &&
          node.id.type === 'Identifier'
        ) {
          for (const variable of context.sourceCode.getDeclaredVariables(node)) {
            waitForVars.add(variable);
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapExpr(node.callee);
        const matchesMember =
          callee?.type === 'MemberExpression' &&
          isViExpr(callee.object) &&
          staticPropertyName(callee) === 'waitFor';
        const matchesIdentifier =
          callee?.type === 'Identifier' && waitForVars.has(resolveVariable(context, callee));
        if ((matchesMember || matchesIdentifier) && !hasExplicitTimeoutArg(node.arguments[1])) {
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
