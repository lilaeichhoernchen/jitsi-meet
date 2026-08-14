// ESLint overrides for the chaos harness.
// The harness has its own TypeScript project (it is a Node program rather than part of the web
// bundle), so the type-aware rules need to be pointed at it instead of tests/tsconfig.json.
module.exports = {
    'overrides': [
        {
            'files': [ '*.ts' ],
            parserOptions: {
                project: [ './tests/chaos/tsconfig.json' ],
                sourceType: 'module'
            }
        }
    ]
};
