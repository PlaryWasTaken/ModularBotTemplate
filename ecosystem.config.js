module.exports = {
    apps: [{
        script: './dist/index.js',
        name: 'bot-template',
        min_uptime: '25s',
        cwd: './dist/',
        post_update: ['rm /dist -r && npm run build'],
    }]
}