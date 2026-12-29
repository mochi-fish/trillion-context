// 测试子进程往回交一条结果。
export type Measured = { samples: number[] } | { value: number; n: number };

/** 给 bench/run.ts 看的一条结果；单独跑子进程时直接打印。 */
export function emit(id: string, params: Record<string, unknown>, result: Measured): void {
    if (process.send) process.send({ id, params, result });
    else console.log(id, JSON.stringify(params), JSON.stringify(result));
}
