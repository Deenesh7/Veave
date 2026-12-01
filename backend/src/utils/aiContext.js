const { AsyncLocalStorage } = require('node:async_hooks');

/**
 AI request is for. A signed-in request (auth middleware) or a background job (template job manager) says whose it is, so every
 * call made to OpenRouter underneath can be recorded against that user, without passing the user through every function.
 */
const storage = new AsyncLocalStorage();

const get = () => storage.getStore() || {};
const run = (context, fn) => storage.run({ ...get(), ...context }, fn);
/** For the rest of the current request. */
const enter = (context) => storage.enterWith({ ...get(), ...context });

module.exports = { get, run, enter };
