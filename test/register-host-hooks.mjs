/**
 * Test-only resolver for DSH's host packages.
 *
 * The profile's actual linked-root resolver is exercised by installing the
 * bundle in DSH. This hook lets the same compiled plugin run under plain
 * Electron-as-Node tests by resolving the three bare imports to the ASAR
 * files they resolve to inside the running host.
 */
import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
if (installDir === undefined || installDir.length === 0) {
  throw new Error('DSH_INSTALL_DIR is required to resolve the DSH 0.3.0-rc.4 host packages for these tests')
}
const scopeDir = path.dirname(installDir)

const direct = {
  '@deepseek-ai/dsh-tools': path.join(scopeDir, 'dsh-tools', 'lib', 'index.js'),
  '@deepseek-ai/dsh-llm': path.join(scopeDir, 'dsh-llm', 'lib', 'index.js'),
  '@deepseek-ai/schemastery': path.join(scopeDir, 'schemastery', 'lib', 'index.mjs'),
}

let registered = false
if (!registered) {
  registered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.hasOwn(direct, specifier)) {
        return { url: pathToFileURL(direct[specifier]).href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
}
