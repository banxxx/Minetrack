const http = require('http')
const format = require('util').format

const express = require('express') // 新增
const WebSocket = require('ws')
const finalHttpHandler = require('finalhandler')
const serveStatic = require('serve-static')

const logger = require('./logger')

const HASHED_FAVICON_URL_REGEX = /hashedfavicon_([a-z0-9]{32}).png/g

function getRemoteAddr(req) {
  return req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.connection.remoteAddress
}

class Server {
  static getHashedFaviconUrl(hash) {
    return format('/hashedfavicon_%s.png', hash)
  }

  constructor(app) {
    this._app = app

    // 创建 Express 应用
    this._express = express()

    this.createHttpServer()
    this.createWebSocketServer()
  }

  createHttpServer() {
    // 只注册前置中间件
    // 日志中间件
    this._express.use((req, res, next) => {
      logger.log('info', '%s requested: %s', getRemoteAddr(req), req.url)
      next()
    })

    // 处理 hashed favicon 请求
    this._express.get(/\/hashedfavicon_([a-z0-9]{32})\.png/, (req, res, next) => {
      const faviconHash = req.params[0]
      if (this.handleFaviconRequest(res, faviconHash)) {
        return
      }
      next()
    })

    // 使用 Express 应用创建 HTTP 服务器
    this._http = http.createServer(this._express)
  }

  registerStaticHandlers() {
    const distServeStatic = serveStatic('dist/')
    const faviconsServeStatic = serveStatic('favicons/')

    // 静态文件服务
    this._express.use(distServeStatic)
    this._express.use(faviconsServeStatic)

    // 404 处理 - 必须放在最后
    this._express.use((req, res) => {
      finalHttpHandler(req, res)()
    })
  }

  handleFaviconRequest = (res, faviconHash) => {
    for (const serverRegistration of this._app.serverRegistrations) {
      if (serverRegistration.faviconHash && serverRegistration.faviconHash === faviconHash) {
        const buf = Buffer.from(serverRegistration.lastFavicon.split(',')[1], 'base64')

        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=604800'
        }).end(buf)

        return true
      }
    }

    return false
  }

  createWebSocketServer() {
    this._wss = new WebSocket.Server({
      server: this._http
    })

    this._wss.on('connection', (client, req) => {
      logger.log('info', '%s connected, total clients: %d', getRemoteAddr(req), this.getConnectedClients())

      client.on('close', () => {
        logger.log('info', '%s disconnected, total clients: %d', getRemoteAddr(req), this.getConnectedClients())
      })

      this._app.handleClientConnection(client)
    })
  }

  listen(host, port) {
    this._http.listen(port, host)

    logger.log('info', 'Started on %s:%d', host, port)
    logger.log('info', 'Express routes registered:', this._express._router ? 'yes' : 'no')
  }

  // 获取 Express 实例的方法
  getExpressApp() {
    return this._express
  }

  broadcast(payload) {
    this._wss.clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload)
      }
    })
  }

  getConnectedClients() {
    let count = 0
    this._wss.clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        count++
      }
    })
    return count
  }
}

module.exports = Server
