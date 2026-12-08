export interface HistoryMock {
    port: number;
    url: string;
    token: string;
    tokenFile: string;
    conversations: number;
    close(): Promise<void>;
}

export function startHistoryMock(opts: { corpusDir: string; stateDir: string; port?: number; blockSize?: number }): Promise<HistoryMock>;
