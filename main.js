const App = require('./lib/app')
const logger = require('./lib/logger')
const config = require('./config')
// 没有数据库时，需要手动从 servers.json 加载
const servers = require('./servers.json')
const ServerRegistration = require('./lib/servers')

const app = new App()

if (!config.serverGraphDuration) {
  logger.log('warn', '"serverGraphDuration" is not defined in config.json - defaulting to 3 minutes!')
  config.serverGraphDuration = 3 * 60 * 10000
}

if (!config.logToDatabase) {
  logger.log('warn', 'Database logging is not enabled. You can enable it by setting "logToDatabase" to true in config.json.')
  logger.log('warn', 'API endpoints will not be available without database logging.')

  servers.forEach((server, serverId) => {
    if (!server.color) {
      let hash = 0
      for (let i = server.name.length - 1; i >= 0; i--) {
        hash = server.name.charCodeAt(i) + ((hash << 5) - hash)
      }

      const color = Math.floor(Math.abs((Math.sin(hash) * 10000) % 1 * 16777216)).toString(16)
      server.color = '#' + Array(6 - color.length + 1).join('0') + color
    }

    app.serverRegistrations.push(new ServerRegistration(app, serverId, server))
  })

  app.handleReady()
} else {
  app.loadDatabase(() => {
    app.handleReady()
    // API 端点已经在 handleReady() 中注册了,不需要额外的代码
  })
}
