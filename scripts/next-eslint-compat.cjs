const eslint = require('eslint');

// Next 15 removes legacy options for flat config only with ESLint 9 or later.
// ESLint 8.57 exposes the same flat API and also rejects those options.
if (eslint.ESLint.version.startsWith('8.57.')) {
  const loadESLint = eslint.loadESLint;
  eslint.loadESLint = async function loadCompatibleESLint(options) {
    const ESLint = await loadESLint(options);
    if (!options?.useFlatConfig) {
      return ESLint;
    }

    return class extends ESLint {
      constructor({ useEslintrc, extensions, ...flatOptions }) {
        super(flatOptions);
      }
    };
  };
}
