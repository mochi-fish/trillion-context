// 用 --import 装进每个测速进程（包括被测的代理）：
// 1. 不许连本机以外的地址，跑测速不会碰到外网；
// 2. 代理进程经 IPC 回答自己用了多少 CPU、内存、写了多少盘，并能被要求正常退出
//    （Windows 上 kill 是硬杀，走不到存盘）。
// 另外，父进程没了就跟着退：中途出错或按了 Ctrl+C，不留东西在后台。
import net from "node:net";

const LOOPBACK = /^(127\.|::1$|::ffff:127\.|localhost$|0\.0\.0\.0$)/;
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const o = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
    if (o.path === undefined && !LOOPBACK.test(typeof o.host === "string" ? o.host : "localhost")) {
        process.nextTick(() => this.destroy(new Error(`bench: 不连外网（${o.host}）`)));
        return this;
    }
    return connect.apply(this, args);
};

if (process.send) process.on("disconnect", () => process.exit(1));
if (process.env.BENCH_PROXY === "1") {
    process.on("message", (msg) => {
        if (msg === "stop") {
            process.emit("SIGTERM");
            // 真关掉 DSH 时它的连接也断了；不断的话，代理要等空闲连接过期，每次白等四秒
            for (const h of process._getActiveHandles()) if (h instanceof net.Socket && h.server) h.destroy();
        } else if (msg === "usage") process.send({ cpu: process.cpuUsage(), resources: process.resourceUsage() });
    });
}
