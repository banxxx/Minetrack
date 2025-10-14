const Database = require('./database')
const PingController = require('./ping')
const Server = require('./server')
const { TimeTracker } = require('./time')
const MessageOf = require('./message')

const config = require('../config')
const minecraftVersions = require('../minecraft_versions')

// 生成服务器唯一标识：ip:port
function getServerKey(ip, port) {
  return `${ip}:${port || 25565}`
}

class App {
  serverRegistrations = []

  constructor() {
    this.pingController = new PingController(this)
    this.server = new Server(this)
    this.timeTracker = new TimeTracker(this)
  }

  // 获取 Express 实例
  getExpressApp() {
    // Server 实例应该包含 Express app
    return this.server.getExpressApp()
  }

  ensurePingControllerRunning() {
    const logger = require('./logger')

    if (this.serverRegistrations.length === 1) {
      logger.log('info', 'Starting ping controller with first server')
      this.pingController.schedule()
    } else {
      // 不手动触发，避免并发冲突
      logger.log('info', 'New server added, will be pinged in next scheduled cycle (up to 30s)')
    }
  }

  loadDatabase(callback) {
    this.database = new Database(this)

    // Setup database instance
    this.database.ensureIndexes(() => {
      // 先加载服务器配置
      this.loadServersFromDatabase(() => {
        this.database.loadGraphPoints(config.graphDuration, () => {
          this.database.loadRecords(() => {
            if (config.oldPingsCleanup && config.oldPingsCleanup.enabled) {
              this.database.initOldPingsDelete(callback)
            } else {
              callback()
            }
          })
        })
      })
    })
  }

  loadServersFromDatabase(callback) {
    const servers = require('../servers.json')
    const ServerRegistration = require('./servers')

    // 加载静态配置的服务器
    servers.forEach((serverConfig, index) => {
      const registration = new ServerRegistration(this, serverConfig.ip, serverConfig)
      this.serverRegistrations.push(registration)
    })

    // 从数据库加载动态添加的服务器
    this.database.loadServerConfigs((dbServers) => {
      dbServers.forEach(dbServer => {
        // ===== 修改：使用 ip:port 组合检查 =====
        const serverKey = getServerKey(dbServer.ip, dbServer.port)
        const exists = this.serverRegistrations.some(
          reg => getServerKey(reg.data.ip, reg.data.port) === serverKey
        )

        if (!exists) {
          const serverConfig = {
            name: dbServer.name,
            ip: dbServer.ip,
            port: dbServer.port,
            type: dbServer.type,
            color: this.generateRandomColor()
          }

          const registration = new ServerRegistration(this, dbServer.ip, serverConfig)
          this.serverRegistrations.push(registration)
        }
      })

      callback()
    })
  }

  // 生成随机颜色
  generateRandomColor() {
    const colors = [
      '#00FF00', '#0000FF', '#FF0000', '#FFFF00',
      '#FF00FF', '#00FFFF', '#FFA500', '#800080'
    ]
    return colors[Math.floor(Math.random() * colors.length)]
  }

  handleReady() {
    this.server.listen(config.site.ip, config.site.port)

    // Allow individual modules to manage their own task scheduling
    if (this.serverRegistrations.length > 0) {
      this.pingController.schedule()
    } else {
      const logger = require('./logger')
      logger.log('info', 'No servers registered, ping controller not started')
      logger.log('info', 'Add servers via API or servers.json to begin tracking')
    }

    // 在服务器启动后注册 API
    if (config.logToDatabase) {
      this.setupAPIEndpoints()
    } else {
      // 没有数据库时也要注册静态文件服务
      this.server.registerStaticHandlers()
    }
  }

  setupAPIEndpoints() {
    const express = this.getExpressApp()

    if (!express) {
      console.error('Cannot find Express app instance for API setup')
      return
    }

    const bodyParser = require('body-parser')
    const logger = require('./logger')

    logger.log('info', 'Setting up API endpoints...')

    express.use('/api', bodyParser.json())
    express.use('/api', bodyParser.urlencoded({ extended: true }))

    express.use('/api', (req, res, next) => {
      res.header('Access-Control-Allow-Origin', '*')
      res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With')
      res.header('Access-Control-Max-Age', '86400')

      if (req.method === 'OPTIONS') {
        return res.sendStatus(200)
      }

      next()
    })

    // 健康检查
    express.get('/api/health', (req, res) => {
      res.json({
        status: 'ok',
        timestamp: Date.now(),
        servers: this.serverRegistrations.length
      })
    })

    // 获取所有服务器列表
    express.get('/api/servers', (req, res) => {
      const serversData = this.serverRegistrations.map((reg, index) => ({
        id: index,
        name: reg.data.name,
        ip: reg.data.ip,
        port: reg.data.port || 25565,
        type: reg.data.type,
        color: reg.data.color
      }))

      res.json({
        success: true,
        count: serversData.length,
        data: serversData
      })
    })

    // 添加新服务器
    express.post('/api/servers/add', (req, res) => {
      const { name, ip, port, type } = req.body

      if (!name || !ip) {
        return res.status(400).json({
          success: false,
          error: res.message
        })
      }

      const serverPort = port || 25565

      // 先检查数据库中是否存在
      this.database.getServerConfigByIpAndPort(ip, serverPort, (existingServer, err) => {
        if (err) {
          logger.log('error', 'Error checking server existence:', err.message)
          return res.status(500).json({
            success: false,
            error: 'Database error'
          })
        }

        // 数据库中已存在
        if (existingServer && existingServer.enabled === 1) {
          return res.status(409).json({
            success: true,
            error: '此IP:端口组合已经存在'
          })
        }

        // 检查内存中是否存在（包括从 servers.json 加载的）
        const serverKey = getServerKey(ip, serverPort)
        const exists = this.serverRegistrations.some(reg => {
          const regPort = reg.data.port || 25565 // 处理 undefined 的情况
          const regKey = getServerKey(reg.data.ip, regPort)
          return regKey === serverKey
        })

        if (exists) {
          return res.status(409).json({
            success: true,
            error: '此IP:端口组合已经存在'
          })
        }

        // 如果数据库中存在但被禁用，可以选择重新启用
        if (existingServer && existingServer.enabled === 0) {
          this.database.enableServerConfig(ip, serverPort, (success, enableErr) => {
            if (enableErr) {
              return res.status(500).json({
                success: false,
                error: enableErr.message
              })
            }

            // 重新加载到内存
            const serverConfig = {
              name: existingServer.name,
              ip: existingServer.ip,
              port: existingServer.port,
              type: existingServer.type,
              color: this.generateRandomColor()
            }

            const ServerRegistration = require('./servers')
            const registration = new ServerRegistration(this, serverKey, serverConfig)
            this.serverRegistrations.push(registration)

            logger.log('info', `Server re-enabled: ${name} (${serverKey}:${serverPort})`)

            return res.json({
              success: true,
              message: 'Server re-enabled successfully',
              data: {
                id: this.serverRegistrations.length - 1,
                ...serverConfig
              }
            })
          })
          return
        }

        // 不存在，执行添加逻辑
        const serverConfig = {
          name,
          ip,
          port: serverPort,
          type: type || 'JE'
        }

        this.database.insertServerConfig(serverConfig, (serverId, insertErr) => {
          if (insertErr) {
            logger.log('error', 'Error adding server:', insertErr.message)
            return res.status(500).json({
              success: false,
              error: insertErr.message
            })
          }

          try {
            const ServerRegistration = require('./servers')
            serverConfig.color = this.generateRandomColor()

            const registration = new ServerRegistration(this, serverKey, serverConfig)
            this.serverRegistrations.push(registration)

            this.ensurePingControllerRunning()

            logger.log('info', `Server added: ${name} (${ip}:${serverPort})`)

            res.json({
              success: true,
              message: 'Server added successfully',
              data: {
                id: this.serverRegistrations.length - 1,
                ...serverConfig
              }
            })
          } catch (error) {
            logger.log('error', 'Error registering server:', error.message)
            res.status(500).json({
              success: false,
              error: 'Failed to register server'
            })
          }
        })
      })
    })

    // 更新服务器配置
    express.put('/api/servers/update/:ip/:port', (req, res) => {
      const ip = req.params.ip
      const port = parseInt(req.params.port)
      const { name, type } = req.body // 注意：不允许修改端口

      const updates = {}
      if (name) updates.name = name
      if (type) updates.type = type

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({
          success: false,
          error: 'No valid fields to update'
        })
      }

      // 修改服务器配置 传递 ip 和 port
      this.database.updateServerConfig(ip, port, updates, (success, err) => {
        if (err) {
          return res.status(500).json({
            success: false,
            error: err.message
          })
        }

        if (!success) {
          return res.status(404).json({
            success: false,
            error: 'Server not found'
          })
        }

        // 更新内存中的配置
        const serverKey = getServerKey(ip, port)
        const registration = this.serverRegistrations.find(
          reg => getServerKey(reg.data.ip, reg.data.port) === serverKey
        )

        if (registration) {
          Object.assign(registration.data, updates)
        }

        logger.log('info', `Server updated: ${ip}:${port}`)
        res.json({
          success: true,
          message: 'Server updated successfully'
        })
      })
    })

    // 删除/禁用服务器
    express.delete('/api/servers/:ip/:port', (req, res) => {
      const ip = req.params.ip
      const port = parseInt(req.params.port)

      // 传递 ip 和 port
      this.database.disableServerConfig(ip, port, (success, err) => {
        if (err) {
          return res.status(500).json({
            success: false,
            error: err.message
          })
        }

        if (!success) {
          return res.status(404).json({
            success: false,
            error: 'Server not found'
          })
        }

        // 从内存中移除
        const serverKey = getServerKey(ip, port)
        const index = this.serverRegistrations.findIndex(
          reg => getServerKey(reg.data.ip, reg.data.port) === serverKey
        )

        if (index !== -1) {
          this.serverRegistrations.splice(index, 1)
        }

        logger.log('info', `Server disabled: ${ip}:${port}`)
        res.json({
          success: true,
          message: 'Server disabled successfully'
        })
      })
    })

    // 获取指定服务器的历史数据
    express.get('/api/history/:ip/:port', (req, res) => {
      const ip = req.params.ip
      const port = req.params.port
      const serverKey = getServerKey(ip, port)
      const limit = Math.min(parseInt(req.query.limit) || 1000, 100000)
      const startTime = req.query.start ? parseInt(req.query.start) : null
      const endTime = req.query.end ? parseInt(req.query.end) : null

      // 查询条件使用 ip:port
      let query = 'SELECT timestamp, playerCount FROM pings WHERE ip = ?'
      const params = [serverKey]

      if (startTime) {
        query += ' AND timestamp >= ?'
        params.push(startTime)
      }
      if (endTime) {
        query += ' AND timestamp <= ?'
        params.push(endTime)
      }

      query += ' ORDER BY timestamp DESC LIMIT ?'
      params.push(limit)

      this.database._sql.all(query, params, (err, rows) => {
        if (err) {
          logger.log('error', `API error in /api/history/${serverKey}:`, err.message)
          return res.status(500).json({ success: false, error: err.message })
        }

        res.json({
          success: true,
          ip: ip,
          port: port,
          count: rows.length,
          data: rows
        })
      })
    })

    this.server.registerStaticHandlers()
  }

  handleClientConnection = (client) => {
    if (config.logToDatabase) {
      client.on('message', (message) => {
        if (message === 'requestHistoryGraph') {
          const graphData = this.serverRegistrations.map(serverRegistration => serverRegistration.graphData)

          client.send(MessageOf('historyGraph', {
            timestamps: this.timeTracker.getGraphPoints(),
            graphData
          }))
        }
      })
    }

    const initMessage = {
      config: (() => {
        const minecraftVersionNames = {}
        Object.keys(minecraftVersions).forEach(function (key) {
          minecraftVersionNames[key] = minecraftVersions[key].map(version => version.name)
        })

        return {
          graphDurationLabel: config.graphDurationLabel || (Math.floor(config.graphDuration / (60 * 60 * 1000)) + 'h'),
          graphMaxLength: TimeTracker.getMaxGraphDataLength(),
          serverGraphMaxLength: TimeTracker.getMaxServerGraphDataLength(),
          servers: this.serverRegistrations.map(serverRegistration => serverRegistration.getPublicData()),
          minecraftVersions: minecraftVersionNames,
          isGraphVisible: config.logToDatabase
        }
      })(),
      timestampPoints: this.timeTracker.getServerGraphPoints(),
      servers: this.serverRegistrations.map(serverRegistration => serverRegistration.getPingHistory())
    }

    client.send(MessageOf('init', initMessage))
  }
}

module.exports = App
