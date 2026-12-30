/** 已失败的静态依赖被模块映射记住，只有重新载入页面才能恢复。 */
export class PaneReloadRequired extends Error {
  constructor() {
    super('Pane dependency unavailable');
    this.name = 'PaneReloadRequired';
  }
}
