const { withAppBuildGradle } = require("expo/config-plugins");

const marker = "// Lumina release signing guard";
function applyReleaseSigning(source) {
  if (source.includes(marker)) return source;
  // Retain debug signing for debug only. CI may inject its own release config.
  const releaseBlock = /release\s*\{[\s\S]*?signingConfig signingConfigs\.debug/;
  if (!releaseBlock.test(source)) throw new Error("Review Android release signing template before building.");
  source = source.replace(releaseBlock, (block) => block.replace("signingConfig signingConfigs.debug", "signingConfig null"));
  return source + `
${marker}
def luminaSigning = ["STORE_FILE", "STORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD"].collectEntries { name ->
    [(name): System.getenv("LFF_ANDROID_" + name)]
}
if (luminaSigning.values().every { it }) {
    android.signingConfigs.create("luminaRelease") {
        storeFile file(luminaSigning.STORE_FILE)
        storePassword luminaSigning.STORE_PASSWORD
        keyAlias luminaSigning.KEY_ALIAS
        keyPassword luminaSigning.KEY_PASSWORD
    }
    android.buildTypes.release.signingConfig = android.signingConfigs.luminaRelease
}
// Evaluated after CI signing injection; never silently emit an unsigned/debug release.
gradle.taskGraph.whenReady { graph ->
    if (graph.allTasks.any { it.project == project && it.name.toLowerCase().contains("release") }) {
        def signing = android.buildTypes.release.signingConfig
        if (signing == null || signing == android.signingConfigs.debug ||
            signing.keyAlias == "androiddebugkey" || signing.storeFile == null ||
            signing.storeFile.name == "debug.keystore" || !signing.storeFile.exists() ||
            !signing.storePassword || !signing.keyAlias || !signing.keyPassword) {
            throw new GradleException("Release signing is missing or uses a debug key. Configure the existing release key through CI or LFF_ANDROID_* secrets.")
        }
    }
}
`;
}
module.exports = (config) => withAppBuildGradle(config, (mod) => {
  if (mod.modResults.language !== "groovy") throw new Error("Unsupported Android Gradle format.");
  mod.modResults.contents = applyReleaseSigning(mod.modResults.contents);
  return mod;
});
module.exports.applyReleaseSigning = applyReleaseSigning;
