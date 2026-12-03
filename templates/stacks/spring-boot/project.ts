// SPDX-License-Identifier: Apache-2.0
import { loopbackPreview } from '../loopback-preview.ts'
import type { TemplateOptions } from '../../../sdk/typescript/src/index.ts'
import images from '../native/images.json'
import watchedBuild from '../watched-build.sh' with { type: 'text' }
import agents from './AGENTS.md' with { type: 'text' }
import dev from './dev.sh' with { type: 'text' }
import wrapperLicense from './maven-wrapper-LICENSE.md' with { type: 'text' }
import wrapperNotice from './maven-wrapper-NOTICE.md' with { type: 'text' }
import wrapperProperties from './maven-wrapper.properties' with { type: 'text' }
import mavenSettings from './maven-settings.xml' with { type: 'text' }
import wrapper from './mvnw.sh' with { type: 'text' }
import pom from './pom.xml' with { type: 'text' }
import application from './src/main/java/example/Application.java' with { type: 'text' }
import controller from './src/main/java/example/GreetingController.java' with { type: 'text' }
import settings from './src/main/resources/application.properties' with { type: 'text' }
import test from './src/test/java/example/ApplicationTest.java' with { type: 'text' }

export function springBootProject(image = images.java) {
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Stack templates require a digest-pinned image')
  return {
    name: 'spring-boot', from: image, isolation: 'container', units: undefined, workdir: '/data',
    env: {
      JAVA_HOME: '/opt/java/openjdk',
      PATH: '/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      MAVEN_USER_HOME: '/data/.hermitbox/maven',
      MAVEN_OPTS: '-Dmaven.repo.local=/data/.hermitbox/repository',
    },
    files: {
      'AGENTS.md': agents, 'pom.xml': pom, mvnw: wrapper,
      '.mvn/maven.config': '-s\n${maven.multiModuleProjectDirectory}/.mvn/settings.xml\n',
      '.mvn/settings.xml': mavenSettings,
      '.mvn/wrapper/maven-wrapper.properties': wrapperProperties,
      '.mvn/wrapper/LICENSE': wrapperLicense, '.mvn/wrapper/NOTICE': wrapperNotice,
      'src/main/java/example/Application.java': application,
      'src/main/java/example/GreetingController.java': controller,
      'src/main/resources/application.properties': settings,
      'src/test/java/example/ApplicationTest.java': test,
      'dev.sh': dev, 'scripts/watch-build.sh': watchedBuild,
    },
    run: ['sh mvnw -B -C verify'],
    ready: 'test -s target/server.jar',
    start: 'exec sh dev.sh',
    preview: loopbackPreview(3000),
  } satisfies TemplateOptions
}
