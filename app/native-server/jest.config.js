module.exports = {
  // Transpile only: a type-checking ts-jest worker holds a TypeScript
  // language service (about 1 GB on a cold cache, half that without it).
  // Types are checked by tsc --noEmit, locally and in CI.
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      // CommonJS output as tsc emits it: transpiling file by file under NodeNext
      // would keep import() native, which jest's CommonJS runtime cannot load.
      { tsconfig: { isolatedModules: true, module: 'CommonJS', moduleResolution: 'Node10' } },
    ],
  },
  testEnvironment: 'node',
  // One worker per core swaps a shared machine; CI runners have it to themselves.
  // MOKUTAB_TEST_WORKERS raises it where RAM allows.
  maxWorkers: process.env.MOKUTAB_TEST_WORKERS || (process.env.CI ? '50%' : 2),
  roots: ['<rootDir>/src'],
  // Keeps the operations journal out of the bridge's real state directory for
  // every test file, not just the ones that remember to set the override.
  setupFiles: ['<rootDir>/jest.setup-env.js'],
  testMatch: ['**/__tests__/**/*.ts', '**/?(*.)+(spec|test).ts'],
  collectCoverage: true,
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.d.ts', '!src/scripts/**/*'],
  coverageDirectory: 'coverage',
  coverageThreshold: {
    global: {
      branches: 70,
      functions: 80,
      lines: 80,
      statements: 80,
    },
  },
};
