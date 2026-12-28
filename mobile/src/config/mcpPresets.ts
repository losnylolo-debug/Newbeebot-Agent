import type {McpTransport} from '../protocol/resources';

/**
 * Ready-to-use MCP servers, so the editor starts from a working suggestion
 * instead of a blank form. Every URL here was checked against the vendor's
 * own docs; the entries the built-in phone kernel can reach are network
 * transports (stdio needs a desktop host to spawn the process).
 */
export interface McpPreset {
  /** The name the server is stored under; the user can still rename it. */
  name: string;
  /** One line on what it adds, in the UI language. */
  desc: {zh: string; en: string};
  /**
   * McpServer minus its runtime-only fields, spelled out because Omit over an
   * interface with an index signature collapses every property to unknown.
   */
  server: {
    name: string;
    type: McpTransport;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    timeout?: number;
    disabled?: boolean;
    tool_name_prefix?: string;
    scope?: string;
  };
}

export const MCP_PRESETS: McpPreset[] = [
  {
    name: 'libtv',
    desc: {
      zh: '哩布哩布素材：生图 / 生视频 / 音频，积分制人民币计价，保存后授权',
      en: 'LiblibAI media: images, video and audio; credit-based CNY pricing, authorize after saving',
    },
    server: {name: 'libtv', type: 'streamable-http', url: 'https://mcp.liblib.tv/mcp'},
  },
  {
    name: 'higgsfield',
    desc: {
      zh: 'Higgsfield 素材与整站生成，积分制美元计价，保存后授权',
      en: 'Higgsfield media and whole-site generation; credit-based USD pricing, authorize after saving',
    },
    server: {name: 'higgsfield', type: 'streamable-http', url: 'https://mcp.higgsfield.ai/mcp'},
  },
  {
    name: 'context7',
    desc: {
      zh: '随时查最新开发文档与 API 用法，免费',
      en: 'Up-to-date library docs and API usage on demand; free',
    },
    server: {name: 'context7', type: 'streamable-http', url: 'https://mcp.context7.com/mcp'},
  },
  {
    name: 'amap',
    desc: {
      zh: '高德地图：定位、路线、周边搜索；把 YOUR_KEY 换成高德开放平台的 Key',
      en: 'Amap (Gaode): geocoding, routes and nearby search; replace YOUR_KEY with an Amap open-platform key',
    },
    server: {name: 'amap', type: 'sse', url: 'https://mcp.amap.com/sse?key=YOUR_KEY'},
  },
];

/** The preset that matches a server name already on the list, if any. */
export function presetFor(name: string): McpPreset | undefined {
  return MCP_PRESETS.find(p => p.name === name);
}