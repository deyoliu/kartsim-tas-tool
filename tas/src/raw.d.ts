// The KartSim client reads its data tables with Vite's `?raw` imports (since the #26 upgrade); its own declaration
// (client/src/physics/raw.d.ts) is outside this project's `include`, so tsc needs the same one here.
declare module '*?raw' {
  const content: string;
  export default content;
}
