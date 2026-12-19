module.exports = {
    testEnvironment: 'jsdom',
    testEnvironmentOptions: { url: 'http://localhost', pretendToBeVisual: true },
    moduleNameMapper: {
        '^@lib/(.*)$': '<rootDir>/src/lib/$1',
        '^@popup/(.*)$': '<rootDir>/src/popup/$1',
        '^@background/(.*)$': '<rootDir>/src/background/$1',
        '^@content/(.*)$': '<rootDir>/src/content/$1',
        '^../lib/(.*)$': '<rootDir>/src/lib/$1'
    },
    setupFilesAfterEnv: ['<rootDir>/tests/setup.js'],
    testPathIgnorePatterns: ['/node_modules/', '/dist/', '/.claude/'],
    collectCoverage: true,
    coverageDirectory: 'coverage',
    coverageReporters: ['text', 'lcov'],
    collectCoverageFrom: [
        'src/**/*.js',
        '!src/lib/defaultDictionaries.js'
    ],
    verbose: true,
    testTimeout: 10000,
    moduleFileExtensions: ['js', 'json', 'node']
}; 