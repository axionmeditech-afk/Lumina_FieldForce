const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  { files: ["server.js"], languageOptions: { sourceType: "commonjs", globals: { __dirname: "readonly" } } },
  {
    ignores: ["dist/**", "server_dist/**", ".audit/**", ".attendance-check-*/**", ".expo/**", "android/**", "ios/**"],
  }
]);
