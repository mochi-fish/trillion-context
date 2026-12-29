# 每一版的更新日志

一版一个文件，名字是 `v<版本>.md`，和 `release v<版本>` 那个提交一起进来。推标签、npm 发成以后，`release-npm-trillion.yml` 拿它建 GitHub Release，后面自动接上安装方法和对比链接。没写就发不出去，`release/*` 分支的 CI 也会先报。

写给装的人看：这一版要不要升、改了什么、升级时要动手的事。只写这一版新增的，照代码和 `CHANGELOG.md` 写，不用写安装方法。安全修复只写现在怎样，不写怎么利用。

1.1.14 和更早的写在 [Releases](https://github.com/mochi-fish/trillion-context/releases) 页面上，这里没有。
