// SPDX-License-Identifier: Apache-2.0
/** wrangler bundles a .wasm import as a compiled module and a .data import as bytes (wrangler.toml's rules). */
declare module '*.wasm' {
  const module: WebAssembly.Module
  export default module
}
declare module '*.data' {
  const bytes: ArrayBuffer
  export default bytes
}
