const sqlite = require('sqlite3')

const logger = require('./logger')

const config = require('../config')
const { TimeTracker } = require('./time')

function getServerKey(ip, port) {
  return `${ip}:${port || 25565}`
}

class Database {
  constructor(app) {
    this._app = app
    this._sql = new sqlite.Database('database.sql')
  }

  getDailyDatabase() {
    if (!config.createDailyDatabaseCopy) {
      return
    }

    const date = new Date()
    const fileName = `database_copy_${date.getDate()}-${date.getMonth() + 1}-${date.getFullYear()}.sql`

    if (fileName !== this._currentDatabaseCopyFileName) {
      if (this._currentDatabaseCopyInstance) {
        this._currentDatabaseCopyInstance.close()
      }

      this._currentDatabaseCopyInstance = new sqlite.Database(fileName)
      this._currentDatabaseCopyFileName = fileName

      // Ensure the initial tables are created
      // This does not created indexes since it is only inserted to
      this._currentDatabaseCopyInstance.serialize(() => {
        this._currentDatabaseCopyInstance.run('CREATE TABLE IF NOT EXISTS pings (timestamp BIGINT NOT NULL DEFAULT 0, ip TINYTEXT, playerCount MEDIUMINT NOT NULL DEFAULT 0)', err => {
          if (err) {
            logger.log('error', 'Cannot create initial table for daily database')
            throw err
          }
        })
      })
    }

    return this._currentDatabaseCopyInstance
  }

  ensureIndexes(callback) {
    const handleError = err => {
      if (err) {
        this._logger.log('error', 'Cannot initialize server_configs table: %s', err.message)
        callback()
      }
    }

    this._sql.serialize(() => {
      this._sql.run('CREATE TABLE IF NOT EXISTS pings (timestamp BIGINT NOT NULL DEFAULT 0, ip TINYTEXT, playerCount MEDIUMINT NOT NULL DEFAULT 0)', handleError)
      this._sql.run('CREATE TABLE IF NOT EXISTS players_record (timestamp BIGINT, ip TINYTEXT NOT NULL PRIMARY KEY, playerCount MEDIUMINT)', handleError)

      // 唯一约束改为 ip + port
      this._sql.run(`CREATE TABLE IF NOT EXISTS server_configs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      ip TEXT NOT NULL,
      port INTEGER DEFAULT 25565,
      type TEXT DEFAULT 'JE',
      enabled INTEGER DEFAULT 1,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      UNIQUE(ip, port)
    )`, handleError)

      this._sql.run('CREATE INDEX IF NOT EXISTS ip_index ON pings (ip, playerCount)', handleError)
      this._sql.run('CREATE INDEX IF NOT EXISTS timestamp_index on PINGS (timestamp)', [], err => {
        handleError(err)
        callback()
      })
    })
  }

  loadServerConfigs(callback) {
    this._sql.all('SELECT * FROM server_configs WHERE enabled = 1 ORDER BY id', (err, rows) => {
      if (err) {
        logger.log('error', 'Cannot load server configs from database')
        throw err
      }
      callback(rows || [])
    })
  }

  // 插入服务器配置
  insertServerConfig(serverConfig, callback) {
    const statement = this._sql.prepare(`
    INSERT INTO server_configs (name, ip, port, type, enabled, created_at, updated_at) 
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `)

    const timestamp = Date.now()
    statement.run(
      serverConfig.name,
      serverConfig.ip,
      serverConfig.port || 25565,
      serverConfig.type || 'JE',
      timestamp,
      timestamp,
      function (err) {
        if (err) {
          logger.log('error', `Cannot insert server config: ${err.message}`)
          callback(null, err)
        } else {
          callback(this.lastID, null)
        }
      }
    )
    statement.finalize()
  }

  // 更新服务器配置
  updateServerConfig(ip, port, updates, callback) {
    const allowedFields = ['name', 'type']
    const setFields = []
    const values = []

    Object.keys(updates).forEach(key => {
      if (allowedFields.includes(key)) {
        setFields.push(`${key} = ?`)
        values.push(updates[key])
      }
    })

    if (setFields.length === 0) {
      return callback(false, new Error('No valid fields to update'))
    }

    setFields.push('updated_at = ?')
    values.push(Date.now())
    values.push(ip)
    values.push(port)

    const statement = this._sql.prepare(`
    UPDATE server_configs 
    SET ${setFields.join(', ')} 
    WHERE ip = ? AND port = ?
  `)

    statement.run(values, function (err) {
      if (err) {
        logger.log('error', `Cannot update server config: ${err.message}`)
        callback(false, err)
      } else {
        callback(this.changes > 0, null)
      }
    })
    statement.finalize()
  }

  // 禁用服务器(软删除)
  disableServerConfig(ip, port, callback) {
    const statement = this._sql.prepare(`
    UPDATE server_configs 
    SET enabled = 0, updated_at = ? 
    WHERE ip = ? AND port = ?
  `)

    statement.run(Date.now(), ip, port, function (err) {
      if (err) {
        logger.log('error', `Cannot disable server config: ${err.message}`)
        callback(false, err)
      } else {
        callback(this.changes > 0, null)
      }
    })
    statement.finalize()
  }

  // 启用服务器
  enableServerConfig(ip, port, callback) {
    const statement = this._sql.prepare(`
    UPDATE server_configs 
    SET enabled = 1, updated_at = ? 
    WHERE ip = ? AND port = ?
  `)

    statement.run(Date.now(), ip, port, function (err) {
      if (err) {
        logger.log('error', `Cannot enable server config: ${err.message}`)
        callback(false, err)
      } else {
        callback(this.changes > 0, null)
      }
    })
    statement.finalize()
  }

  // 根据 IP 获取服务器配置
  getServerConfigByIp(ip, callback) {
    this._sql.get('SELECT * FROM server_configs WHERE ip = ?', [ip], (err, row) => {
      if (err) {
        logger.log('error', `Cannot get server config for ${ip}`)
        callback(null, err)
      } else {
        callback(row || null, null)
      }
    })
  }

  // 根据 IP 和端口获取服务器配置
  getServerConfigByIpAndPort(ip, port, callback) {
    this._sql.get(
      'SELECT * FROM server_configs WHERE ip = ? AND port = ?',
      [ip, port],
      (err, row) => {
        if (err) {
          logger.log('error', `Cannot get server config for ${ip}:${port}`)
          callback(null, err)
        } else {
          callback(row || null, null)
        }
      }
    )
  }

  loadGraphPoints(graphDuration, callback) {
    // Query recent pings
    const endTime = TimeTracker.getEpochMillis()
    const startTime = endTime - graphDuration

    this.getRecentPings(startTime, endTime, pingData => {
      const relativeGraphData = []

      for (const row of pingData) {
        // Load into temporary array
        // This will be culled prior to being pushed to the serverRegistration
        let graphData = relativeGraphData[row.ip]
        if (!graphData) {
          relativeGraphData[row.ip] = graphData = [[], []]
        }

        // DANGER!
        // This will pull the timestamp from each row into memory
        // This is built under the assumption that each round of pings shares the same timestamp
        // This enables all timestamp arrays to have consistent point selection and graph correctly
        graphData[0].push(row.timestamp)
        graphData[1].push(row.playerCount)
      }

      Object.keys(relativeGraphData).forEach(serverKey => {
        // Match IPs to serverRegistration object
        for (const serverRegistration of this._app.serverRegistrations) {
          const regKey = getServerKey(serverRegistration.data.ip, serverRegistration.data.port)

          if (regKey === serverKey) {
            const graphData = relativeGraphData[serverKey]

            // Push the data into the instance and cull if needed
            serverRegistration.loadGraphPoints(startTime, graphData[0], graphData[1])

            break
          }
        }
      })

      // Since all timestamps are shared, use the array from the first ServerRegistration
      // This is very dangerous and can break if data is out of sync
      if (Object.keys(relativeGraphData).length > 0) {
        const serverKey = Object.keys(relativeGraphData)[0]
        const timestamps = relativeGraphData[serverKey][0]

        this._app.timeTracker.loadGraphPoints(startTime, timestamps)
      }

      callback()
    })
  }

  loadRecords(callback) {
    // 处理空数组情况
    if (this._app.serverRegistrations.length === 0) {
      logger.log('info', 'No servers to load records for, skipping...')
      callback()
      return
    }

    let completedTasks = 0

    this._app.serverRegistrations.forEach(serverRegistration => {
      // Find graphPeaks
      // This pre-computes the values prior to clients connecting
      serverRegistration.findNewGraphPeak()

      const serverKey = getServerKey(serverRegistration.data.ip, serverRegistration.data.port)

      // Query recordData
      // When complete increment completeTasks to know when complete
      this.getRecord(serverKey, (hasRecord, playerCount, timestamp) => {
        if (hasRecord) {
          serverRegistration.recordData = {
            playerCount,
            timestamp: TimeTracker.toSeconds(timestamp)
          }
        } else {
          this.getRecordLegacy(serverKey, (hasRecordLegacy, playerCountLegacy, timestampLegacy) => {
            // New values that will be inserted to table
            let newTimestamp = null
            let newPlayerCount = null

            // If legacy record found, use it for insertion
            if (hasRecordLegacy) {
              newTimestamp = timestampLegacy
              newPlayerCount = playerCountLegacy
            }

            // Set record to recordData
            serverRegistration.recordData = {
              playerCount: newPlayerCount,
              timestamp: TimeTracker.toSeconds(newTimestamp)
            }

            // Insert server entry to records table
            const statement = this._sql.prepare('INSERT INTO players_record (timestamp, ip, playerCount) VALUES (?, ?, ?)')
            statement.run(newTimestamp, serverKey, newPlayerCount, err => {
              if (err) {
                logger.error(`Cannot insert initial player count record of ${serverKey}`)
                throw err
              }
            })
            statement.finalize()
          })
        }

        // Check if completedTasks hit the finish value
        // Fire callback since #readyDatabase is complete
        if (++completedTasks === this._app.serverRegistrations.length) {
          callback()
        }
      })
    })
  }

  getRecentPings(startTime, endTime, callback) {
    this._sql.all('SELECT * FROM pings WHERE timestamp >= ? AND timestamp <= ?', [
      startTime,
      endTime
    ], (err, data) => {
      if (err) {
        logger.log('error', 'Cannot get recent pings')
        throw err
      }
      callback(data)
    })
  }

  getRecord(serverKey, callback) {
    this._sql.all('SELECT playerCount, timestamp FROM players_record WHERE ip = ?', [
      serverKey
    ], (err, data) => {
      if (err) {
        logger.log('error', `Cannot get ping record for ${serverKey}`)
        throw err
      }

      // Record not found
      if (data[0] === undefined) {
        // eslint-disable-next-line node/no-callback-literal
        callback(false)
        return
      }

      const playerCount = data[0].playerCount
      const timestamp = data[0].timestamp

      // Allow null player counts and timestamps, the frontend will safely handle them
      // eslint-disable-next-line node/no-callback-literal
      callback(true, playerCount, timestamp)
    })
  }

  // Retrieves record from pings table, used for converting to separate table
  getRecordLegacy(serverKey, callback) {
    this._sql.all('SELECT MAX(playerCount), timestamp FROM pings WHERE ip = ?', [
      serverKey
    ], (err, data) => {
      if (err) {
        logger.log('error', `Cannot get legacy ping record for ${serverKey}`)
        throw err
      }

      // For empty results, data will be length 1 with [null, null]
      const playerCount = data[0]['MAX(playerCount)']
      const timestamp = data[0].timestamp

      // Allow null timestamps, the frontend will safely handle them
      // This allows insertion of free standing records without a known timestamp
      if (playerCount !== null) {
        // eslint-disable-next-line node/no-callback-literal
        callback(true, playerCount, timestamp)
      } else {
        // eslint-disable-next-line node/no-callback-literal
        callback(false)
      }
    })
  }

  insertPing(serverKey, timestamp, unsafePlayerCount) {
    // 确保 timestamp 有默认值(当前时间)
    const safeTimestamp = timestamp || Date.now()
    // 确保 playerCount 有默认值 0
    const safePlayerCount = (unsafePlayerCount !== null && unsafePlayerCount !== undefined) ? unsafePlayerCount : 0

    this._insertPingTo(serverKey, safeTimestamp, safePlayerCount, this._sql)

    // Push a copy of the data into the database copy, if any
    // This creates an "insert only" copy of the database for archiving
    const dailyDatabase = this.getDailyDatabase()
    if (dailyDatabase) {
      this._insertPingTo(serverKey, safeTimestamp, safePlayerCount, dailyDatabase)
    }
  }

  _insertPingTo(serverKey, timestamp, playerCount, db) {
    const statement = db.prepare('INSERT INTO pings (timestamp, ip, playerCount) VALUES (?, ?, ?)')
    statement.run(timestamp, serverKey, playerCount, err => {
      if (err) {
        logger.error(`Cannot insert ping record of ${serverKey} at ${timestamp}`)
        logger.error(err)
        // 不要抛出错误,避免程序崩溃
        // throw err
      }
    })
    statement.finalize()
  }

  updatePlayerCountRecord(serverKey, playerCount, timestamp) {
    const statement = this._sql.prepare('UPDATE players_record SET timestamp = ?, playerCount = ? WHERE ip = ?')
    statement.run(timestamp, playerCount, serverKey, err => {
      if (err) {
        logger.error(`Cannot update player count record of ${serverKey} at ${timestamp}`)
        throw err
      }
    })
    statement.finalize()
  }

  initOldPingsDelete(callback) {
    // Delete old pings on startup
    logger.info('Deleting old pings..')
    this.deleteOldPings(() => {
      const oldPingsCleanupInterval = config.oldPingsCleanup.interval || 3600000
      if (oldPingsCleanupInterval > 0) {
        // Delete old pings periodically
        setInterval(() => this.deleteOldPings(), oldPingsCleanupInterval)
      }

      callback()
    })
  }

  deleteOldPings(callback) {
    // The oldest timestamp that will be kept
    const oldestTimestamp = TimeTracker.getEpochMillis() - config.graphDuration

    const deleteStart = TimeTracker.getEpochMillis()
    const statement = this._sql.prepare('DELETE FROM pings WHERE timestamp < ?;')
    statement.run(oldestTimestamp, err => {
      if (err) {
        logger.error('Cannot delete old pings')
        throw err
      } else {
        const deleteTook = TimeTracker.getEpochMillis() - deleteStart
        logger.info(`Old pings deleted in ${deleteTook}ms`)

        if (callback) {
          callback()
        }
      }
    })
    statement.finalize()
  }
}

module.exports = Database
