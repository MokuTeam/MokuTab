module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Each worker takes 500-700 MB with ts-jest, so the default (one per core)
  // can swap a shared machine. MOKUTAB_TEST_WORKERS raises it where RAM allows.
  maxWorkers: process.env.MOKUTAB_TEST_WORKERS || 2,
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
