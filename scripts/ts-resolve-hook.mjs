import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/**
 * Node.js ESM loader hook that resolves TypeScript NodeNext `.js` relative
 * specifiers (e.g. `../lib/mcp/http.js`) to their sibling `.ts` source files
 * when running directly on Node 22+ without a build step.
 *
 * Vercel compiles `.ts` files to `.js` 1:1 in production, so production
 * Node.js ESM resolves the `.js` specifiers natively without this hook.
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const isRelativeJs =
      (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js');

    if (isRelativeJs && context.parentURL?.startsWith('file:')) {
      const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
      const candidateUrl = new URL(tsSpecifier, context.parentURL);
      try {
        await access(fileURLToPath(candidateUrl));
        return await nextResolve(tsSpecifier, context);
      } catch {
        // Fall through and rethrow original resolution error.
      }
    }

    throw error;
  }
}
