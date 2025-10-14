# Minetrack
本项目原根据[Minetrack](https://github.com/Cryptkeeper/Minetrack)进行二次修改，提供了独立的api接口，方便其他项目调用。若想获取原项目请[点击](https://github.com/Cryptkeeper/Minetrack)链接跳转至园项目地址。

---

Minetrack 让您轻松关注您喜爱的 Minecraft 服务器。简单且易于定制，Minetrack 可以轻松运行在任何硬件上。可用于监控、分析或仅供娱乐。[查看演示](https://minetrack.me)。

### 特性
- 🚀 实时 Minecraft 服务器玩家数量追踪，可自定义更新速度。
- 📝 历史玩家数量日志记录，包含 24 小时峰值和玩家数量记录追踪。
- 📈 可自定义时间范围的历史图表。
- 📦 开箱即用的仪表板，具有各种可自定义的排序和查看选项。
- 📱（不错的）移动端支持。
- 🕹 同时支持 Minecraft Java 版和 Minecraft 基岩版。

## 安装
1. 需要 Node 12.4.0+（您可以使用 `node -v` 检查您的版本）
2. 确保 ```config.json``` 中的所有内容都正确。
3. 通过编辑 ```servers.json``` 文件添加/删除服务器，```servers.json``` 文件默认空数组，需要手动添加服务器信息，也可在应用程序中添加服务器数据，手动添加格式如下：
    ```
    [
	    {
            "name": "Hypixel",
            "ip": "mc.hypixel.net",
            "type": "PC"
	    },
    ]
    ```
4. 运行 ```npm install```
5. 运行 ```npm run build```（这会将 `assets/` 打包到 `dist/`）
6. 运行 ```node main.js``` 启动系统（可能需要 sudo！）

（还有 ```install.sh``` 和 ```start.sh```，但它们可能不适用于您的操作系统。）

数据库日志记录默认启用，这会使项目默认安装 sqlite3 驱动程序。您可以在 ```config.json``` 中通过将 ```logToDatabase``` 设置为 false 来禁用它。

## Docker
Minetrack 可以通过此仓库使用 Docker 以多种方式构建和运行：

### 直接使用 Docker 构建和部署
```
# 构建名为 minetrack、标签为 latest 的镜像
docker build . --tag minetrack:latest

# 启动容器，退出时删除
# 将容器端口 8080 发布到主机端口 80
docker run --rm --publish 80:8080 minetrack:latest
```

可以通过修改参数来更改发布的端口，例如：
* 发布到主机端口 8080：`--publish 8080:8080`
* 发布到本地主机（从而禁止外部访问）：`--publish 127.0.0.1:8080:8080`

### 使用 docker-compose 构建和部署
```
# 构建并启动服务
docker-compose up --build

# 停止服务并删除构建产物
docker-compose down
```

## Nginx 反向代理
以下配置使 Nginx 能够作为本地主机 8080 端口上可用的 Minetrack 实例的反向代理：
```
server {
    server_name minetrack.example.net;
    listen 80;
    location / {
        proxy_pass http://localhost:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
    }
}
```