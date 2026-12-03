// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from 'bun:test'
import { builtinTemplate } from '../src/builtin-template.ts'

test('Spring Boot ships its Maven wrapper, locked distribution and Java application', () => {
  const plan = builtinTemplate('spring-boot')
  expect(plan?.name).toBe('spring-boot')
  if (!plan?.files) throw new Error('Missing Spring Boot starter')
  expect(plan.from).toMatch(
    /eclipse-temurin:21-jdk-alpine@sha256:[a-f0-9]{64}$/,
  )
  expect(plan.files['.mvn/wrapper/maven-wrapper.properties']).toMatch(
    /distributionSha256Sum=[a-f0-9]{64}/,
  )
  expect(plan.files['.mvn/maven.config']).toMatch(
    /\$\{maven\.multiModuleProjectDirectory\}\/\.mvn\/settings\.xml/,
  )
  expect(plan.files['.mvn/settings.xml']).toContain(
    '<mirrorOf>central</mirrorOf>',
  )
  expect(plan.files['.mvn/settings.xml']).toContain(
    'https://maven-central.storage-download.googleapis.com/maven2/',
  )
  expect(plan.files['pom.xml']).toContain('spring-boot-starter-webmvc')
  expect(plan.files['src/main/java/example/Application.java']).toContain(
    '@SpringBootApplication',
  )
  expect(plan.files['AGENTS.md']).toContain('sh mvnw')
  expect(plan.preview?.port).toBe(3000)
  expect(String(plan.preview?.check)).toContain('wget -Y off')
})
