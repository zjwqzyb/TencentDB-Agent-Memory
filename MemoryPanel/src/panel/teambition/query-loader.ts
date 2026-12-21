import type { CreateUserTbQueryService } from './contracts.js';

interface CoreTaskSourceModule {
  TeambitionQuery?: {
    createUserTbQueryService?: CreateUserTbQueryService;
  };
}

interface CompiledCoreTeambitionModule {
  createUserTbQueryService?: CreateUserTbQueryService;
}

// Variables keep MemoryCore outside Panel's TypeScript rootDir.
const CORE_TASK_SOURCE_MODULE = '../../../../MemoryCore/src/task-source/index.js';
const CORE_COMPILED_MODULE = new URL('./core-query/index.js', import.meta.url).href;
const IS_COMPILED_PANEL = /\/dist\//.test(import.meta.url);

export async function loadCreateUserTbQueryService(): Promise<CreateUserTbQueryService> {
  if (IS_COMPILED_PANEL) {
    const module = await import(CORE_COMPILED_MODULE) as CompiledCoreTeambitionModule;
    if (typeof module.createUserTbQueryService !== 'function') {
      throw new Error('Compiled Core Teambition query factory is unavailable');
    }
    return module.createUserTbQueryService;
  }
  const module = await import(CORE_TASK_SOURCE_MODULE) as CoreTaskSourceModule;
  const factory = module.TeambitionQuery?.createUserTbQueryService;
  if (typeof factory !== 'function') {
    throw new Error('Core TeambitionQuery.createUserTbQueryService is unavailable');
  }
  return factory;
}
