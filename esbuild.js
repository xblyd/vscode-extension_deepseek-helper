const esbuild = require('esbuild');
const { existsSync, mkdirSync } = require('fs');

const watch = process.argv.includes('--watch');

// 确保 dist 目录存在
if (!existsSync('dist')) {
  mkdirSync('dist', { recursive: true });
}

const buildOptions = {
  entryPoints: ['./src/extension.ts'],
  bundle: true,
  outfile: './dist/extension.js',  // 输出到 dist 目录
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node16',
  sourcemap: false,
  minify: true,
  keepNames: true,
  logLevel: 'info',
};

async function build() {
  try {
    console.log('🔨 Building extension...');
    
    if (watch) {
      const context = await esbuild.context(buildOptions);
      console.log('👀 Watching for changes...');
      await context.watch();
    } else {
      await esbuild.build(buildOptions);
      console.log('✅ Build complete!');
      
      // 检查生成的文件
      if (existsSync('./dist/extension.js')) {
        const stats = require('fs').statSync('./dist/extension.js');
        console.log(`📦 Extension size: ${Math.round(stats.size / 1024)}KB`);
      }
    }
  } catch (error) {
    console.error('❌ Build failed:', error);
    process.exit(1);
  }
}

build();
