import { registerHooks } from 'node:module';

// Upstream tests run against TypeScript sources with relative .js imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!/^\.\.?\/.*\.js$/.test(specifier) || (error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') {
        throw error;
      }
      return nextResolve(specifier.slice(0, -3) + '.ts', context);
    }
  },
});
