// SPDX-License-Identifier: Apache-2.0
/** Named, pinned projects used by the CLI builder and the control's first-use preparation. */
import { angularProject } from './angular/project.ts'
import { crewProject } from './assistant/crewai/project.ts'
import { assistantProject } from './assistant/project.ts'
import { astroProject } from './astro/project.ts'
import { backendProject } from './backend/project.ts'
import { browserUseProject } from './browser-project/browser-use/project.ts'
import { browserProject } from './browser-project/project.ts'
import { dataProject } from './data/project.ts'
import { desktopProject } from './desktop-project/project.ts'
import { expoWebProject } from './expo-web/project.ts'
import { jsRuntimeProject } from './js-runtime/project.ts'
import { jupyterProject } from './jupyter/project.ts'
import { knowledgeProject } from './knowledge/project.ts'
import { laravelProject } from './laravel/project.ts'
import { llamaProject } from './llama-cpp/project.ts'
import { mongodbProject } from './mongodb/project.ts'
import { mysqlProject } from './mysql/project.ts'
import nativeImages from './native/images.json'
import { nativeProject } from './native/project.ts'
import { nestjsProject } from './nestjs/project.ts'
import { nextProject } from './nextjs/project.ts'
import { nuxtProject } from './nuxt/project.ts'
import { pgvectorProject } from './pgvector/project.ts'
import { phoenixProject } from './phoenix/project.ts'
import { pythonProject } from './python/project.ts'
import { railsProject } from './rails/project.ts'
import { reactRouterProject } from './react-router/project.ts'
import { rustProject } from './rust/project.ts'
import { serverProject } from './server/project.ts'
import { solidStartProject } from './solidstart/project.ts'
import { springBootProject } from './spring-boot/project.ts'
import { sveltekitProject } from './sveltekit/project.ts'
import { vectorProject } from './vector/project.ts'
import { reactProject } from './vite-react/project.ts'
import { vueProject } from './vue/project.ts'

export function builtinProject(name: string, image?: string) {
  switch (name) {
    case 'ai-sdk-chat':
    case 'mastra':
    case 'openai-agents':
      return assistantProject(name, image)
    case 'crewai':
      return crewProject(image)
    case 'browser-use':
      return browserUseProject(image)
    case 'desktop':
      return !image || image === nativeImages.desktop ? desktopProject(image) : undefined
    case 'angular':
      return angularProject(image)
    case 'astro':
      return astroProject(image)
    case 'nuxt':
      return nuxtProject(image)
    case 'expo-web':
      return expoWebProject(image)
    case 'jupyter':
      return jupyterProject(image)
    case 'langgraph':
    case 'llamaindex':
      return knowledgeProject(name, image)
    case 'laravel':
      return laravelProject(image)
    case 'llama-cpp':
      return llamaProject(image)
    case 'mongodb':
      return mongodbProject(image)
    case 'mysql':
      return mysqlProject(image)
    case 'nestjs':
      return nestjsProject(image)
    case 'nextjs':
      return nextProject(image)
    case 'playwright':
    case 'puppeteer':
      return browserProject(name, image)
    case 'pgvector':
      return pgvectorProject(image)
    case 'phoenix':
      return phoenixProject(image)
    case 'rails':
      return railsProject(image)
    case 'react-router':
      return reactRouterProject(image)
    case 'solidstart':
      return solidStartProject(image)
    case 'spring-boot':
      return springBootProject(image)
    case 'sveltekit':
      return sveltekitProject(image)
    case 'vite-react':
      return reactProject(image)
    case 'qdrant':
    case 'typesense':
      return vectorProject(name,image)
    case 'vue':
      return vueProject(image)
    default:
      return (
        backendProject(name, image) ??
        pythonProject(name, image) ??
        dataProject(name, image) ??
        serverProject(name, image) ??
        jsRuntimeProject(name, image) ??
        nativeProject(name, image) ??
        rustProject(name, image)
      )
  }
}
