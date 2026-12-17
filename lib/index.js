/**
 * dsh-chat-all —— 七个 chat 插件的聚合壳。
 *
 * 这个包本身不注册任何工具：它的实质是 `cordis.patch.yml`（由仓库根的
 * aggregate.json 生成），把七个子插件逐条 insert 进 profile。壳在 patch 里
 * 也占一行（id 与包名相同），所以这个模块必须能被 import 且能被 apply。
 *
 * @module dsh-chat-all
 */

/** 插件名。 */
export const name = 'dsh-chat-all'

/** 不依赖任何服务：子插件各自声明自己的 inject。 */
export const inject = []

/** 壳没有自己的行为；子插件由 patch 里的行各自挂载。 */
export function apply() {}
