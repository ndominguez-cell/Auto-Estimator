import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';

const eslintConfig = defineConfig([
  ...nextVitals,
  {
    rules: {
      // eslint-plugin-react-hooks 7 (pulled in by eslint-config-next 16) errors
      // on setState inside an effect. This app loads client data that way
      // (`useEffect(() => { load(); }, [load])`). That is existing behavior,
      // not a Next.js 16 runtime break, so the upgrade does not rewrite it.
      'react-hooks/set-state-in-effect': 'off',
    },
  },
  // eslint-config-next already ignores the Next build dirs. Repeat them here
  // and add the OpenNext/Wrangler output so `eslint .` does not lint generated
  // files after a Worker build. `.eslintrc.json` is gone: `next lint` was
  // removed in Next.js 16, and eslint-config-next@16 is flat-config only.
  globalIgnores([
    '.next/**',
    'out/**',
    'build/**',
    'next-env.d.ts',
    '.open-next/**',
    '.wrangler/**',
  ]),
]);

export default eslintConfig;
