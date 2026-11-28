// SPDX-License-Identifier: Apache-2.0
module.exports = (api) => {
  const mount = api.cache.using(() => process.env.HERMITBOX_PREVIEW_PATH || '')
  return {
    presets: ['babel-preset-expo'],
    // Expo's web refresh and terminal reload clients build their socket URL from the
    // page host alone. Add the mount only in those two development runtime modules.
    overrides: mount ? [{
      test: (filename) => /[/\\]node_modules[/\\]expo[/\\](?:src|build)[/\\]async-require[/\\](?:hmr|messageSocket)\.[jt]s$/.test(filename || ''),
      plugins: [({ types }) => ({
        visitor: {
          MemberExpression(path) {
            if (path.matchesPattern('window.location.host')) {
              path.replaceWith(types.binaryExpression('+', types.cloneNode(path.node), types.stringLiteral(mount)))
              path.skip()
            }
          },
        },
      })],
    }] : [],
  }
}
