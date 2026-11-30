import { randomBytes } from 'node:crypto';
import type { Frame, World } from '../page/frames.ts';
import { checkException } from '../page/frames.ts';
import type { Element } from '../dom/element.ts';
import { EvaluationError, StaleElementError } from '../errors.ts';
import { budget, type WaitOptions } from '../utils.ts';

export const MAX_SCRIPT_LENGTH = 32_768;
export const MAX_ARGUMENT_LENGTH = 32_768;
const MAX_RESULT_LENGTH = 262_144;

/** Script compilation and execution occur in Chrome, never in the MCP host. */
export async function evaluateScript(
  frame: Frame,
  script: string,
  arg: unknown,
  options: WaitOptions & { world: World; timeout: number; element?: Element },
): Promise<Record<string, unknown>> {
  // Encode twice: a JS string containing JSON, not an object literal. This also
  // preserves own __proto__ keys and keeps argument text separate from code.
  const argument = JSON.stringify(JSON.stringify(arg));
  try {
    const step = budget(options, 'evaluation');
    const run = (binding?: string) => {
      const bindElement = binding
        ? `
        const boundElement = globalThis[${JSON.stringify(binding)}];
        try { delete globalThis[${JSON.stringify(binding)}]; } catch {}
        if (!boundElement?.isConnected) return { type: 'detached' };
      `
        : '';
      const expression = `(async () => {
        ${bindElement}
        const value = await (async (arg${binding ? ', el' : ''}) => {
          ${script}
        })(JSON.parse(${argument})${binding ? ', boundElement' : ''});
        if (value === undefined) return { type: 'undefined' };
        const json = JSON.stringify(value);
        if (json === undefined) throw new TypeError('Return a JSON-serializable value or undefined');
        if (json.length > ${MAX_RESULT_LENGTH}) throw new RangeError('Script result exceeds ${MAX_RESULT_LENGTH} JSON characters; return a smaller projection');
        return { type: 'json', json };
      })()`;
      const wait = step();
      return frame.evaluate<unknown>(expression, undefined, {
        world: options.world,
        ...wait,
        executionTimeout: wait.timeout,
      });
    };
    let packet: unknown;
    const element = options.element;
    if (element) {
      packet = await element.withObject(
        async (objectId, objectGroup) => {
          // Only Runtime.evaluate supports a renderer execution deadline. A non-enumerable,
          // self-deleting globalThis getter hands it the exact resolved node (including nodes
          // inside closed shadow roots) without firing DOM events or leaving branded strings.
          const contextId = await frame.context(options.world, step());
          element.assertValid();
          const binding = `__$${randomBytes(12).toString('hex')}`;
          let consumed = false;
          try {
            const wait = step();
            const setup = await element.session.sendWith('Runtime.callFunctionOn', wait, {
              objectId,
              objectGroup,
              functionDeclaration: `function(name) {
              const target = this;
              Object.defineProperty(globalThis, name, {
                configurable: true,
                enumerable: false,
                get() {
                  try { delete globalThis[name]; } catch {}
                  return target;
                },
              });
            }`,
              arguments: [{ value: binding }],
              returnByValue: true,
            });
            checkException(setup);
            element.assertValid();
            const result = await run(binding);
            consumed = true;
            element.assertValid();
            return result;
          } finally {
            if (!consumed && !element.session.closed) {
              // Disarm in the original realm even when the caller stopped waiting for setup.
              void element.session
                .sendWith(
                  'Runtime.evaluate',
                  { timeout: 1000 },
                  {
                    contextId,
                    expression: `try { delete globalThis[${JSON.stringify(binding)}]; } catch {}`,
                    timeout: 1000,
                    returnByValue: true,
                  },
                )
                .catch(() => {});
            }
          }
        },
        { world: options.world, ...step() },
      );
    } else {
      packet = await run();
    }
    // Main-world builtins may be modified by the page. Check the envelope again
    // on the host; this bounds returned data, not arbitrary page memory usage.
    if (!packet || typeof packet !== 'object') throw new EvaluationError('Invalid script result');
    if ('type' in packet && packet.type === 'detached')
      throw new StaleElementError('Element was removed from its document', {
        reason: 'node-detached',
      });
    if ('type' in packet && packet.type === 'undefined') return { type: 'undefined' };
    if (
      !('type' in packet) ||
      packet.type !== 'json' ||
      !('json' in packet) ||
      typeof packet.json !== 'string' ||
      packet.json.length > MAX_RESULT_LENGTH
    )
      throw new EvaluationError('Invalid or oversized script result');
    return { type: 'json', value: JSON.parse(packet.json) as unknown };
  } catch (error) {
    if (error instanceof EvaluationError) throw new EvaluationError(error.message.slice(0, 4000));
    throw error;
  }
}
