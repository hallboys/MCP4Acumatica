// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// `node --test` cannot resolve the extensionless imports used across src/.
// Import this file first, then load the module under test with a dynamic
// import(), and "./foo" resolves to "./foo.ts".

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const extensionless = /^\.\.?\//.test(specifier) && !/\.(ts|js|mjs|json|md|sh)$/.test(specifier);
    const fromSource = context.parentURL?.includes("/node_modules/") === false;
    return nextResolve(extensionless && fromSource ? `${specifier}.ts` : specifier, context);
  },
});
