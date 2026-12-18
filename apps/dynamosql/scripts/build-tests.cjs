const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const outdir = process.argv[2];
const list = (cmd) =>
  execSync(cmd, { cwd: root }).toString().trim().split('\n').filter(Boolean);

const keepFilesSeparate = {
  name: 'keep-files-separate',
  setup(build) {
    build.onResolve({ filter: /^@dynamosql\/shared/ }, (args) => ({
      path: require.resolve(args.path, { paths: [args.resolveDir] }),
    }));
    build.onResolve({ filter: /^(\.|@\/)/ }, (args) => {
      if (args.kind === 'entry-point') {
        return undefined;
      }
      if (!args.path.startsWith('@/')) {
        return { path: args.path, external: true };
      }
      const target = path.join(root, 'src', args.path.slice(2));
      const relative = path.relative(path.dirname(args.importer), target);
      return {
        path: relative.startsWith('.') ? relative : `./${relative}`,
        external: true,
      };
    });
  },
};

esbuild
  .build({
    entryPoints: list(
      "find src test \\( -name '*.ts' -o -name '*.js' \\) ! -name '*.d.ts'"
    ).map((file) => path.join(root, file)),
    outdir,
    outbase: root,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    sourcemap: 'inline',
    logLevel: 'error',
    tsconfig: path.join(root, 'tsconfig.test.json'),
    plugins: [keepFilesSeparate],
  })
  .then(() => {
    for (const file of list(
      "find src test -type f ! -name '*.ts' ! -name '*.js'"
    )) {
      fs.mkdirSync(path.dirname(path.join(outdir, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(outdir, file));
    }
  })
  .catch(() => process.exit(1));
