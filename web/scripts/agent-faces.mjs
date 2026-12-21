// Writes the AI team's faces (src/components/AgentFace.jsx) as SVG files for the
// pages outside this app: server/public/agents/<name>.svg, served at /agents.
import { build } from 'esbuild';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = join(web, 'node_modules', '.agent-faces.cjs');
await build({
  stdin: {
    contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server'; import Face, { FACES } from './src/components/AgentFace.jsx';
      export const svgs = Object.keys(FACES).map((id) => [id, renderToStaticMarkup(<Face id={id} name={id[0].toUpperCase() + id.slice(1)} />)]);`,
    resolveDir: web, loader: 'jsx',
  },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile: tmp,
});
const { svgs } = (await import(pathToFileURL(tmp).href)).default;
const out = join(web, '..', 'server', 'public', 'agents');
mkdirSync(out, { recursive: true });
for (const [id, svg] of svgs) writeFileSync(join(out, `${id}.svg`), svg);
rmSync(tmp);
console.log('Wrote', svgs.map(([id]) => id).join(', '));
