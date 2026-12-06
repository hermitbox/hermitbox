/** wrangler bundles a .wasm import as a compiled module (wrangler.toml's rules). */
declare module '*.wasm' {
  const module: WebAssembly.Module
  export default module
}
