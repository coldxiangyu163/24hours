// Shared by the Web and Electron builds. Group the pure message dictionaries
// separately from the store so changing copy does not invalidate the runtime.
export const rendererChunks = [
  {
    name: 'vendor-react',
    test: /[\\/]node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/,
    priority: 25,
  },
  {
    name: 'vendor-xterm',
    test: /[\\/]node_modules[\\/]@xterm[\\/]/,
    priority: 20,
  },
  {
    name: 'vendor-icons',
    test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
    priority: 15,
  },
  {
    name: 'shared-domain',
    test: /[\\/]packages[\\/]shared[\\/]/,
    priority: 14,
  },
  {
    name: 'feature-i18n',
    test: /[\\/]packages[\\/]renderer[\\/]src[\\/]i18n[\\/](?:.+\.)?(?:en|zh-CN)\.ts$/,
    priority: 12,
  },
  {
    name: 'workspace-state',
    test: /[\\/]packages[\\/]renderer[\\/]src[\\/]store[\\/]/,
    priority: 11,
  },
];
