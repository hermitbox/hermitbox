// SPDX-License-Identifier: Apache-2.0
export default {
  expo: {
    name: 'Expo web project',
    slug: 'hermitbox-expo-web',
    platforms: ['web'],
    web: { bundler: 'metro', output: 'single' },
    experiments: { baseUrl: process.env.HERMITBOX_PREVIEW_PATH || '' },
  },
}
