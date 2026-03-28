import * as vscode from 'vscode';
import axios, { AxiosError } from 'axios';
import { z } from 'zod';

// 状态管理类
class PanelState {
    private static _instance: PanelState;
    
    // 面板状态
    questionPanelContent: string = '';
    questionPanelInput: string = '';
    resultPanelContent: string = '';
    resultPanelTitle: string = 'DeepSeek结果';
    
    // 代码优化状态
    optimizedCode: string | null = null;
    lastSelectionInfo: {
        documentUri: string;
        selection: vscode.Selection;
    } | null = null;
    
    private constructor() {}
    
    public static get instance(): PanelState {
        if (!PanelState._instance) {
            PanelState._instance = new PanelState();
        }
        return PanelState._instance;
    }
    
    // 保存到VS Code全局状态
    saveToContext(context: vscode.ExtensionContext) {
        context.globalState.update('panelState', {
            questionPanelContent: this.questionPanelContent,
            questionPanelInput: this.questionPanelInput,
            resultPanelContent: this.resultPanelContent,
            resultPanelTitle: this.resultPanelTitle,
            optimizedCode: this.optimizedCode,
            lastSelectionInfo: this.lastSelectionInfo
        });
    }
    
    // 从VS Code全局状态恢复
    restoreFromContext(context: vscode.ExtensionContext) {
        const savedState = context.globalState.get<any>('panelState');
        if (savedState) {
            this.questionPanelContent = savedState.questionPanelContent || '';
            this.questionPanelInput = savedState.questionPanelInput || '';
            this.resultPanelContent = savedState.resultPanelContent || '';
            this.resultPanelTitle = savedState.resultPanelTitle || 'DeepSeek结果';
            this.optimizedCode = savedState.optimizedCode || null;
            
            if (savedState.lastSelectionInfo) {
                this.lastSelectionInfo = {
                    documentUri: savedState.lastSelectionInfo.documentUri,
                    selection: new vscode.Selection(
                        savedState.lastSelectionInfo.selection.start.line,
                        savedState.lastSelectionInfo.selection.start.character,
                        savedState.lastSelectionInfo.selection.end.line,
                        savedState.lastSelectionInfo.selection.end.character
                    )
                };
            }
        }
    }
}

// 面板管理类
class PanelManager {
    private static _instance: PanelManager;
    currentQuestionPanel: vscode.WebviewPanel | null = null;
    currentResultPanel: vscode.WebviewPanel | null = null;
    
    private constructor() {}
    
    public static get instance(): PanelManager {
        if (!PanelManager._instance) {
            PanelManager._instance = new PanelManager();
        }
        return PanelManager._instance;
    }
    
    // 创建或显示问答面板
    showQuestionPanel(context: vscode.ExtensionContext) {
        const state = PanelState.instance;
        
        if (this.currentQuestionPanel) {
            this.currentQuestionPanel.reveal();
            return;
        }
        
        const panel = vscode.window.createWebviewPanel(
            'deepseekQuestion',
            'DeepSeek AI 助手',
            vscode.ViewColumn.Two,
            {
                enableScripts: true,
                retainContextWhenHidden: true
            }
        );
        
        panel.onDidDispose(() => {
            this.currentQuestionPanel = null;
        });
        
        panel.webview.html = getQuestionPanelHtml(state.questionPanelInput, state.questionPanelContent);
        
        panel.webview.onDidReceiveMessage(message => {
            if (message.command === 'askQuestion') {
                const question = message.question;
                state.questionPanelInput = '';
                state.questionPanelContent = '<div class="loading">DeepSeek正在思考您的问题...</div>';
                state.saveToContext(context);
                
                askFreeQuestion(question, context);
            } else if (message.command === 'copyCode') {
                // 处理复制代码命令
                vscode.env.clipboard.writeText(message.code).then(() => {
                    vscode.window.showInformationMessage('代码已复制到剪贴板');
                });
            }
        });
        
        this.currentQuestionPanel = panel;
    }
    
    // 创建或显示结果面板
    showResultPanel(context: vscode.ExtensionContext) {
        const state = PanelState.instance;
        
        if (this.currentResultPanel) {
            this.currentResultPanel.reveal();
            return;
        }
        
        const panel = vscode.window.createWebviewPanel(
            'deepseekResult',
            state.resultPanelTitle,
            vscode.ViewColumn.Two,
            {
                enableScripts: true,
                retainContextWhenHidden: true
            }
        );
        
        panel.onDidDispose(() => {
            this.currentResultPanel = null;
        });
        
        panel.webview.html = getResultPanelHtml(state.resultPanelContent);
        
        panel.webview.onDidReceiveMessage(message => {
            if (message.command === 'apply') {
                vscode.commands.executeCommand('deepseekHelper.applySuggestion');
            } else if (message.command === 'copyCode') {
                // 处理复制代码命令
                vscode.env.clipboard.writeText(message.code).then(() => {
                    vscode.window.showInformationMessage('代码已复制到剪贴板');
                });
            }
        });
        
        this.currentResultPanel = panel;
    }
    
    // 更新问答面板内容
    updateQuestionPanel(content: string, context: vscode.ExtensionContext) {
        const state = PanelState.instance;
        state.questionPanelContent = content;
        state.saveToContext(context);
        
        if (this.currentQuestionPanel) {
            this.currentQuestionPanel.webview.postMessage({
                type: 'update',
                content: content
            });
        }
    }
    
    // 更新结果面板内容
    updateResultPanel(title: string, content: string, showApplyButton: boolean, context: vscode.ExtensionContext) {
        const state = PanelState.instance;
        state.resultPanelTitle = title;
        state.resultPanelContent = content;
        state.saveToContext(context);
        
        if (this.currentResultPanel) {
            this.currentResultPanel.title = title;
            this.currentResultPanel.webview.postMessage({
                type: 'update',
                content: content,
                showApplyButton: showApplyButton
            });
        }
    }
}

// DeepSeek API请求验证模式
const DeepSeekRequestSchema = z.object({
  prompt: z.string().max(4000, "提示词过长"),
  max_tokens: z.number().optional(),
  temperature: z.number().min(0).max(1).optional(),
});

// 获取当前文件类型
function getFileLanguage(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return 'unknown';
  }

  const fileName = editor.document.fileName;
  const extension = fileName.split('.').pop()?.toLowerCase();

  // 基本的扩展名映射
  const languageMap: { [key: string]: string } = {
    'py': 'python',
    'java': 'java',
    'js': 'javascript',
    'ts': 'typescript',
    'jsx': 'javascript',
    'tsx': 'typescript',
    'cpp': 'cpp',
    'cc': 'cpp',
    'cxx': 'cpp',
    'c++': 'cpp',
    'c': 'c',
    'h': 'cpp',
    'hpp': 'cpp',
    'cs': 'csharp',
    'php': 'php',
    'rb': 'ruby',
    'go': 'go',
    'rs': 'rust',
    'kt': 'kotlin',
    'swift': 'swift',
    'dart': 'dart',
    'scala': 'scala',
    'r': 'r',
    'pl': 'perl',
    'sh': 'bash',
    'ps1': 'powershell',
    'sql': 'sql',
    'html': 'html',
    'css': 'css',
    'scss': 'scss',
    'less': 'less',
    'xml': 'xml',
    'json': 'json',
    'yml': 'yaml',
    'yaml': 'yaml'
  };

  return languageMap[extension || ''] || extension || 'unknown';
}

// 简化的代码检测
function checkCodeSmell(code: string, language: string): string[] {
  const problems: string[] = [];

  // 只保留最基本的通用检查
  const lines = code.split('\n');
  
  // 长行检测
  const longLines = lines.filter(line => line.length > 120).length;
  if (longLines > 0) {
    problems.push(`存在${longLines}行过长代码（超过120个字符）`);
  }
  
  // 文件过大检测
  if (lines.length > 500) {
    problems.push(`文件过大（${lines.length}行），建议拆分`);
  }
  
  // 空行过多检测
  const emptyLines = lines.filter(line => line.trim() === '').length;
  if (emptyLines > lines.length * 0.3) {
    problems.push("空行比例过高，建议整理格式");
  }

  // 非常长的函数检测
  const possibleFunctions = code.match(/function\s+\w+|def\s+\w+|public\s+\w+|private\s+\w+|\w+\s*:\s*function|\w+\s*=>\s*{/g);
  if (possibleFunctions && possibleFunctions.length > 0) {
    // 如果代码很长但函数很少，可能存在超长函数
    const avgLinesPerFunction = lines.length / possibleFunctions.length;
    if (avgLinesPerFunction > 100) {
      problems.push("可能存在过长的函数，建议拆分");
    }
  }

  return problems;
}

// 调用DeepSeek API
async function callDeepSeekAPI(prompt: string): Promise<string> {
  try {
    // 获取API密钥
    const config = vscode.workspace.getConfiguration('deepseekHelper');
    const apiKey = config.get<string>('apiKey');

    if (!apiKey) {
      throw new Error('请先在设置中配置DeepSeek API Key');
    }

    const requestData = {
      model: "deepseek-reasoner",
      messages: [
        {
          role: "user",
          content: prompt
        }
      ],
      stream: true
    };

    console.log('发送请求到DeepSeek API...');

    // 创建流式响应处理
    const streamResponsePromise = new Promise<string>((resolve, reject) => {
      let resultText = '';

      axios.post(
        'https://api.deepseek.com/v1/chat/completions',
        requestData,
        {
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          responseType: 'stream'
        }
      ).then(response => {
        response.data.on('data', (chunk: Buffer) => {
          const textChunk = chunk.toString();
          // 处理SSE格式的数据
          const lines = textChunk.split('\n').filter(line => line.trim() !== '');

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.substring(6);

              // 跳过[DONE]消息
              if (data === '[DONE]') continue;

              try {
                const parsed = JSON.parse(data);
                if (parsed.choices && parsed.choices[0].delta?.content) {
                  const content = parsed.choices[0].delta.content;
                  resultText += content;

                  // 发送更新事件
                  vscode.window.setStatusBarMessage(`DeepSeek思考中: ${resultText.length}字符...`);
                }
              } catch (e) {
                console.error('解析流数据出错:', e, 'Raw data:', data);
              }
            }
          }
        });

        response.data.on('end', () => {
          vscode.window.setStatusBarMessage('DeepSeek完成响应', 3000);
          resolve(resultText);
        });

        response.data.on('error', (err: Error) => {
          reject(err);
        });
      }).catch(reject);
    });

    return await streamResponsePromise;
  } catch (err: unknown) {
    console.error('[DEBUG] 进入日志catch');
    // 确保error是Error类型
    const error = err instanceof Error ? err : new Error(String(err));

    // 临时添加代码，用于记录详细错误信息
    console.error('API调用出错:', error);

    try {
      const fs = require('fs');
      const path = require('path');
      const os = require('os');

      // 使用 os.homedir() 获取用户主目录
      const homeDir = os.homedir();
      console.log('用户主目录:', homeDir);

      // 创建日志目录
      const logDir = path.join(homeDir, 'deepseek-helper-logs');
      console.log('日志目录:', logDir);

      // 确保目录存在
      if (!fs.existsSync(logDir)) {
        fs.mkdirSync(logDir, { recursive: true });
        console.log('已创建日志目录');
      }

      const logFile = path.join(logDir, 'deepseek-error-log.json');
      console.log('日志文件路径:', logFile);

      // 构建基本错误信息对象
      const errorInfo: Record<string, any> = {
        timestamp: new Date().toISOString(),
        errorMessage: error.message,
        stack: error.stack
      };

      // 如果是Axios错误，添加更多信息
      if (axios.isAxiosError(error) && error.response) {
        // 添加响应信息
        errorInfo.status = error.response.status;
        errorInfo.statusText = error.response.statusText;
        errorInfo.responseData = error.response.data;

        // 安全地添加请求信息
        if (error.config) {
          errorInfo.request = {
            url: error.config.url,
            method: error.config.method
          };

          // 安全地处理请求头 (排除敏感信息)
          if (error.config.headers) {
            const headers: Record<string, any> = {};
            // 遍历headers，排除Authorization
            Object.entries(error.config.headers).forEach(([key, value]) => {
              if (key.toLowerCase() !== 'authorization') {
                headers[key] = value;
              }
            });
            errorInfo.request.headers = headers;
          }

          // 安全地处理请求数据
          if (error.config.data) {
            try {
              const data = typeof error.config.data === 'string'
                ? JSON.parse(error.config.data)
                : error.config.data;

              if (data.messages && Array.isArray(data.messages)) {
                errorInfo.request.data = {
                  ...data,
                  messages: data.messages.map((msg: any) => ({
                    role: msg.role,
                    contentLength: msg.content ? msg.content.length : 0
                  }))
                };
              } else {
                errorInfo.request.data = data;
              }
            } catch {
              errorInfo.request.data = '无法解析请求数据';
            }
          }
        }
      }

      // 写入文件
      fs.writeFileSync(logFile, JSON.stringify(errorInfo, null, 2));

      // 通知用户
      vscode.window.showErrorMessage(
        `DeepSeek API错误: ${error.message}`,
        '查看详细日志'
      ).then((selection: string | undefined) => {
        if (selection === '查看详细日志') {
          vscode.workspace.openTextDocument(logFile)
            .then(doc => vscode.window.showTextDocument(doc));
        }
      });

      console.log(`错误日志已保存到: ${logFile}`);
    } catch (loggingError) {
      console.error('保存错误日志失败:', loggingError);
    }

    // 原有的错误处理 - 使用更明确的类型检查
    if (axios.isAxiosError(error)) {
      if (error.response?.data) {
        const errorMsg = JSON.stringify(error.response.data).substring(0, 100);
        vscode.window.setStatusBarMessage(`DeepSeek错误: ${errorMsg}...`, 10000);
      }

      // 根据状态码提供更明确的错误信息
      if (error.response?.status === 422) {
        const errorDetails = error.response.data?.error?.message ||
          JSON.stringify(error.response.data);
        throw new Error(`API请求格式错误: ${errorDetails}`);
      } else if (error.response?.status === 401) {
        throw new Error('API密钥无效或未获授权');
      } else if (error.response?.status === 429) {
        throw new Error('API请求频率超限，请稍后再试');
      } else {
        throw new Error(`API调用失败(${error.response?.status || 'unknown'}): ${error.message}`);
      }
    } else {
      throw new Error(`API调用发生未知错误: ${error.message}`);
    }
  }
}

// 流式调用DeepSeek API，带有更新回调
async function callDeepSeekAPIStream(
  prompt: string,
  onUpdate: (partialContent: string) => void
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const config = vscode.workspace.getConfiguration('deepseekHelper');
    const apiKey = config.get<string>('apiKey');

    if (!apiKey) {
      reject(new Error('请先在设置中配置DeepSeek API Key'));
      return;
    }

    const requestData = {
      model: "deepseek-reasoner",
      messages: [
        {
          role: "user",
          content: prompt
        }
      ],
      stream: true
    };

    let fullResponse = '';
    let buffer = ''; // 添加缓冲区

    axios.post(
      'https://api.deepseek.com/v1/chat/completions',
      requestData,
      {
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        responseType: 'stream'
      }
    ).then(response => {
      response.data.on('data', (chunk: Buffer) => {
        buffer += chunk.toString(); // 将数据添加到缓冲区
        
        // 处理缓冲区中的完整行
        let lines = buffer.split('\n');
        buffer = lines.pop() || ''; // 保留最后一行（可能不完整）
        
        for (const line of lines) {
          if (line.trim() === '') continue;
          
          if (line.startsWith('data: ')) {
            const data = line.substring(6);
            
            if (data === '[DONE]') {
              resolve(fullResponse);
              return;
            }

            try {
              const parsed = JSON.parse(data);
              if (parsed.choices && parsed.choices[0].delta?.content) {
                const content = parsed.choices[0].delta.content;
                fullResponse += content;
                onUpdate(fullResponse);
              }
            } catch (e) {
              console.warn('解析流数据警告:', (e as Error).message, 'Raw data:', data.substring(0, 100) + '...');
              // 不要因为解析错误就中断流程，继续处理
            }
          }
        }
      });

      response.data.on('end', () => {
        // 处理缓冲区中剩余的数据
        if (buffer.trim()) {
          const line = buffer.trim();
          if (line.startsWith('data: ')) {
            const data = line.substring(6);
                        if (data !== '[DONE]') {
              try {
                const parsed = JSON.parse(data);
                if (parsed.choices && parsed.choices[0].delta?.content) {
                  const content = parsed.choices[0].delta.content;
                  fullResponse += content;
                  onUpdate(fullResponse);
                }
              } catch (e) {
                console.warn('处理最后数据时解析错误:', (e as Error).message);
              }
            }
          }
        }
        resolve(fullResponse);
      });

      response.data.on('error', (err: Error) => {
        reject(err);
      });
    }).catch(reject);
  });
}

// 解释代码函数
async function explainCode(code: string, language: string, context: vscode.ExtensionContext): Promise<string> {
  const prompt = `请解释以下${language}代码的功能和运行逻辑。不要改进代码，只需要详细解释它做了什么：

\`\`\`${language}
${code}
\`\`\``;

  try {
    // 复用或创建结果面板
    const panelManager = PanelManager.instance;
    const state = PanelState.instance;
    
    panelManager.showResultPanel(context);
    panelManager.updateResultPanel('DeepSeek代码解释', '<div class="loading">DeepSeek正在分析代码...</div>', false, context);

    // 流式处理响应
    let partialResponse = '';
    const result = await callDeepSeekAPIStream(prompt, (content) => {
      partialResponse = content;
      const formattedContent = formatWithCodeBlocks(content, language);
      panelManager.updateResultPanel('DeepSeek代码解释', formattedContent, false, context);
    });

    return result;
  } catch (error) {
    throw error;
  }
}

// 优化代码函数
async function optimizeCode(code: string, language: string, problems: string[], context: vscode.ExtensionContext): Promise<string> {
  const problemsText = problems.length > 0
    ? `请特别关注以下发现的问题：
${problems.map(p => `- ${p}`).join('\n')}`
    : '';

  const prompt = `请优化以下${language}代码，提高代码质量、可读性和性能。
${problemsText}

请保持与原始代码相同的功能，但使代码更优雅、更高效、更易于维护。
请给出重构后的完整代码，并简要说明优化点：

\`\`\`${language}
${code}
\`\`\``;

  try {
    // 复用或创建结果面板
    const panelManager = PanelManager.instance;
    const state = PanelState.instance;
    
    panelManager.showResultPanel(context);
    panelManager.updateResultPanel('DeepSeek代码优化', '<div class="loading">DeepSeek正在优化代码...</div>', true, context);

    // 流式处理响应
    let partialResponse = '';
    const result = await callDeepSeekAPIStream(prompt, (content) => {
      partialResponse = content;
      const formattedContent = formatWithCodeBlocks(content, language);
      panelManager.updateResultPanel('DeepSeek代码优化', formattedContent, true, context);
      
      // 提取代码部分
      const codeRegex = /```(?:\w+)?\s*([\s\S]*?)\s*```/g;
      const matches = [...content.matchAll(codeRegex)];
      if (matches.length > 0) {
        const lastMatch = matches[matches.length - 1];
        if (lastMatch[1]) {
          state.optimizedCode = lastMatch[1].trim();
          state.saveToContext(context);
        }
      }
    });

    return result;
  } catch (error) {
    throw error;
  }
}

// 自由提问功能
async function askFreeQuestion(question: string, context: vscode.ExtensionContext) {
  try {
    const panelManager = PanelManager.instance;
    const state = PanelState.instance;
    
    panelManager.showQuestionPanel(context);
    
    // 使用流式API调用
    await callDeepSeekAPIStream(question, (content) => {
      const formattedContent = formatWithCodeBlocks(content, 'text');
      state.questionPanelContent = formattedContent;
      state.saveToContext(context);
      panelManager.updateQuestionPanel(formattedContent, context);
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const panelManager = PanelManager.instance;
    const state = PanelState.instance;
    
    state.questionPanelContent += `<div class="error">提问失败: ${errorMessage}</div>`;
    state.saveToContext(context);
    panelManager.updateQuestionPanel(state.questionPanelContent, context);
  }
}

// 获取结果面板的HTML
function getResultPanelHtml(content: string): string {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>DeepSeek结果</title>
      <style>
        body {
          font-family: var(--vscode-editor-font-family);
          font-size: var(--vscode-editor-font-size);
          padding: 20px;
          line-height: 1.6;
          background-color: var(--vscode-editor-background);
          color: var(--vscode-editor-foreground);
          margin: 0;
          text-align: left;
        }
        
        .text-content {
          white-space: pre-wrap;
          word-wrap: break-word;
          line-height: 1.6;
          text-align: left;
        }
        
        .code-block {
          position: relative;
          background-color: var(--vscode-textCodeBlock-background);
          border-radius: 4px;
          margin: 16px 0;
          padding: 16px;
          overflow: hidden;
        }
        
        .copy-button {
          position: absolute;
          top: 8px;
          right: 8px;
          padding: 4px 8px;
          background-color: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          border-radius: 4px;
          cursor: pointer;
          opacity: 0;
          transition: opacity 0.2s;
        }
        
        .code-block:hover .copy-button {
          opacity: 1;
        }
        
        pre {
          margin: 0;
          padding: 16px;
          overflow-x: auto;
          background-color: transparent;
        }
        
        code {
          font-family: var(--vscode-editor-font-family);
          white-space: pre;
          display: block;
        }
        
        .apply-button {
          margin-top: 20px;
          padding: 8px 12px;
          background-color: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          border-radius: 4px;
          cursor: pointer;
          display: none;
        }
        
        .apply-button:hover {
          background-color: var(--vscode-button-hoverBackground);
        }
        
        .loading {
          margin: 20px 0;
          color: var(--vscode-descriptionForeground);
        }
        
        .error {
          color: var(--vscode-errorForeground);
          padding: 10px;
          border: 1px solid var(--vscode-errorForeground);
          border-radius: 4px;
          margin-top: 10px;
        }
      </style>
    </head>
    <body>
      <div id="content">
        ${content}
      </div>
      <button class="apply-button" id="applyButton" onclick="applyOptimization()">应用这个建议</button>
      
      <script>
        const vscode = acquireVsCodeApi();
        
        function applyOptimization() {
          vscode.postMessage({ command: 'apply' });
        }
        
        function copyCode(button) {
          const codeBlock = button.parentElement;
          const code = codeBlock.querySelector('code').innerText;
          vscode.postMessage({
            command: 'copyCode',
            code: code
          });
        }
        
        window.addEventListener('message', event => {
          const message = event.data;
          if (message.type === 'update') {
            document.getElementById('content').innerHTML = message.content;
            
            // 显示或隐藏应用按钮
            const applyButton = document.getElementById('applyButton');
            if (message.showApplyButton) {
              applyButton.style.display = 'block';
            } else {
              applyButton.style.display = 'none';
            }
          }
        });
      </script>
    </body>
    </html>
  `;
}

// 获取问答面板的HTML
function getQuestionPanelHtml(initialInput: string = '', initialContent: string = ''): string {
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>DeepSeek AI 助手</title>
      <style>
        body {
          font-family: var(--vscode-editor-font-family);
          font-size: var(--vscode-editor-font-size);
          padding: 20px;
          line-height: 1.6;
          background-color: var(--vscode-editor-background);
          color: var(--vscode-editor-foreground);
          margin: 0;
          height: 100vh;
          display: flex;
          flex-direction: column;
        }
        
        .header {
          margin-bottom: 20px;
          padding-bottom: 15px;
          border-bottom: 1px solid var(--vscode-panel-border);
        }
        
        .content-area {
          flex: 1;
          overflow-y: auto;
          margin-bottom: 20px;
          padding: 15px;
          background-color: var(--vscode-editor-background);
          border: 1px solid var(--vscode-panel-border);
          border-radius: 4px;
        }
        
        .code-block {
          position: relative;
          background-color: var(--vscode-textCodeBlock-background);
          border-radius: 4px;
          margin: 16px 0;
          padding: 16px;
          overflow: hidden;
        }
        
        .copy-button {
          position: absolute;
          top: 8px;
          right: 8px;
          padding: 4px 8px;
          background-color: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          border-radius: 4px;
          cursor: pointer;
          opacity: 0;
          transition: opacity 0.2s;
        }
        
        .code-block:hover .copy-button {
          opacity: 1;
        }
        
        pre {
          margin: 0;
          padding: 16px;
          overflow-x: auto;
          background-color: transparent;
        }
        
        code {
          font-family: var(--vscode-editor-font-family);
          white-space: pre;
          display: block;
        }
        
        .input-area {
          display: flex;
          gap: 10px;
          padding: 15px;
          background-color: var(--vscode-input-background);
          border: 1px solid var(--vscode-input-border);
          border-radius: 4px;
        }
        
        .question-input {
          flex: 1;
          padding: 10px;
          border: 1px solid var(--vscode-input-border);
          border-radius: 4px;
          background-color: var(--vscode-input-background);
          color: var(--vscode-input-foreground);
          font-family: var(--vscode-editor-font-family);
          font-size: var(--vscode-editor-font-size);
          resize: vertical;
          min-height: 60px;
          outline: none;
        }
        
        .question-input:focus {
          border-color: var(--vscode-focusBorder);
        }
        
        .ask-button {
          padding: 10px 20px;
          background-color: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          border-radius: 4px;
          cursor: pointer;
          align-self: flex-start;
        }
        
        .ask-button:hover {
          background-color: var(--vscode-button-hoverBackground);
        }
        
        .ask-button:disabled {
          opacity: 0.6;
          cursor: not-allowed;
        }
        
        .loading {
          color: var(--vscode-descriptionForeground);
          font-style: italic;
        }
        
        .error {
          color: var(--vscode-errorForeground);
          padding: 10px;
          border: 1px solid var(--vscode-errorForeground);
          border-radius: 4px;
          margin-top: 10px;
        }
      </style>
    </head>
    <body>
      <div class="header">
        <h2>🤖 DeepSeek AI 助手</h2>
      </div>
      
      <div class="content-area" id="contentArea">
        <div id="content">
          ${initialContent || '<div class="text-content">欢迎使用DeepSeek AI助手！请在下方输入您的问题。</div>'}
        </div>
      </div>
      
      <div class="input-area">
        <textarea 
          class="question-input" 
          id="questionInput" 
          placeholder="输入您的问题..."
          rows="3"
        >${initialInput}</textarea>
        <button class="ask-button" id="askButton" onclick="askQuestion()">提问</button>
      </div>
      
      <script>
        const vscode = acquireVsCodeApi();
        const questionInput = document.getElementById('questionInput');
        const askButton = document.getElementById('askButton');
        let isProcessing = false;
        
        function askQuestion() {
          const question = questionInput.value.trim();
          if (!question || isProcessing) return;
          
          isProcessing = true;
          askButton.disabled = true;
          questionInput.value = '';
          
          vscode.postMessage({ 
            command: 'askQuestion',
            question: question
          });
        }
        
        function copyCode(button) {
          const codeBlock = button.parentElement;
          const code = codeBlock.querySelector('code').innerText;
          vscode.postMessage({
            command: 'copyCode',
            code: code
          });
        }
        
        questionInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            askQuestion();
          }
        });
        
        window.addEventListener('message', event => {
          const message = event.data;
          if (message.type === 'update') {
            document.getElementById('content').innerHTML = message.content;
            if (!message.content.includes('loading')) {
              isProcessing = false;
              askButton.disabled = false;
            }
          }
        });
      </script>
    </body>
    </html>
  `;
}
function convertMarkdownToPlainText(text: string): string {
    // 不处理包含在 <> 中的内容
    const blocks = text.split(/(<CODEBLOCK_.*?>)/);
    
    return blocks.map(block => {
        // 如果是占位符，直接返回
        if (block.startsWith('<CODEBLOCK_')) {
            return block;
        }
        
        // 处理普通文本
        let processed = block;
        
        // Markdown 语法处理
        processed = processed
            // 移除标题
            .replace(/^#{1,6}\s+/gm, '')
            // 移除粗体
            .replace(/\*\*(.*?)\*\*/g, '$1')
            // 移除斜体
            .replace(/\*(.*?)\*/g, '$1')
            // 移除下划线
            .replace(/__(.*?)__/g, '$1')
            // 移除行内代码
            .replace(/`([^`]+)`/g, '$1')
            // 移除链接，保留文本
            .replace(/$([^$]+)$$[^)]+$/g, '$1')
            // 移除图片
            .replace(/!$([^$]*)$$[^)]+$/g, '')
            // 移除引用
            .replace(/^>\s+/gm, '')
            // 转换列表
            .replace(/^[-*+]\s+/gm, '• ')
            .replace(/^\d+\.\s+/gm, '')
            // 清理多余空行
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        return processed;
    }).join('');
}

function formatPlainTextLines(text: string): string {
    const lines = text.split('\n');
    let inCodeBlock = false;
    
    return lines.map(line => {
        // 检查是否进入代码块
        if (line.includes('<div class="code-block">')) {
            inCodeBlock = true;
            return line;
        }
        
        // 检查是否离开代码块
        if (line.includes('</div>') && inCodeBlock) {
            inCodeBlock = false;
            return line;
        }
        
        // 如果在代码块内，直接返回
        if (inCodeBlock) {
            return line;
        }
        
        // 如果是普通文本行且不为空
        if (line.trim() && !line.includes('__CODE_BLOCK_')) {
            return `<div class="text-line">${escapeHtml(line)}</div>`;
        }
        
        return line;
    }).join('\n');
}

// 格式化文本，保留代码块
function formatWithCodeBlocks(text: string, language: string): string {
    // 1. 先创建唯一的占位符前缀
    const placeholderPrefix = `CODEBLOCK_${Date.now()}_`;
    const codeBlocks: Array<{id: string, lang: string, code: string}> = [];

    // 2. 提取代码块并使用唯一标识符
    let formattedText = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (match, lang, code) => {
        const id = `${placeholderPrefix}${codeBlocks.length}`;
        codeBlocks.push({
            id,
            lang: lang || language || 'text',
            code: code.trim()
        });
        return `<${id}>`; // 使用HTML标签式占位符，避免被其他处理影响
    });

    // 3. 转换Markdown文本
    formattedText = convertMarkdownToPlainText(formattedText);

    // 4. 恢复代码块
    codeBlocks.forEach(block => {
        const codeHtml = `
            <div class="code-block">
                <button class="copy-button" onclick="copyCode(this)">复制</button>
                <pre><code class="language-${block.lang}">${escapeHtml(block.code)}</code></pre>
            </div>
        `;
        formattedText = formattedText.replace(`<${block.id}>`, codeHtml);
    });

    // 5. 包装普通文本行
    const lines = formattedText.split('\n');
    let inCodeBlock = false;
    formattedText = lines.map(line => {
        if (line.includes('<div class="code-block">')) {
            inCodeBlock = true;
            return line;
        }
        if (line.includes('</div>')) {
            inCodeBlock = false;
            return line;
        }
        if (!inCodeBlock && line.trim()) {
            return `<div class="text-line">${line}</div>`;
        }
        return line;
    }).join('\n');

    return formattedText;
}


// HTML转义函数
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// 激活函数
export function activate(context: vscode.ExtensionContext) {
   console.log('DeepSeek Helper 已激活!');
   
  // 恢复状态
  PanelState.instance.restoreFromContext(context);
  
  // 显示激活通知
  vscode.window.showInformationMessage('DeepSeek助手已激活! 右键菜单中可找到 "DeepSeek AI 助手"');
  
  // 注册命令
  const commands = [
    vscode.commands.registerCommand('deepseekHelper.explainCode', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage('没有活动的编辑器');
        return;
      }

      const selection = editor.selection;
      if (selection.isEmpty) {
        vscode.window.showErrorMessage('请先选择代码');
        return;
      }

      const selectedText = editor.document.getText(selection);
      const language = getFileLanguage();

      try {
        await explainCode(selectedText, language, context);
      } catch (error) {
        vscode.window.showErrorMessage(`解释代码失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
    
    vscode.commands.registerCommand('deepseekHelper.optimizeCode', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showErrorMessage('没有活动的编辑器');
        return;
      }

      const selection = editor.selection;
      if (selection.isEmpty) {
        vscode.window.showErrorMessage('请先选择代码');
        return;
      }

      const selectedText = editor.document.getText(selection);
      const language = getFileLanguage();
      
      const state = PanelState.instance;
      state.lastSelectionInfo = {
        documentUri: editor.document.uri.toString(),
        selection: selection
      };
      state.saveToContext(context);

      try {
        const problems = checkCodeSmell(selectedText, language);
        await optimizeCode(selectedText, language, problems, context);
      } catch (error) {
        vscode.window.showErrorMessage(`优化代码失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
    
    vscode.commands.registerCommand('deepseekHelper.askQuestion', () => {
      PanelManager.instance.showQuestionPanel(context);
    }),
    
    vscode.commands.registerCommand('deepseekHelper.applySuggestion', () => {
      const state = PanelState.instance;
      
      if (!state.optimizedCode) {
        vscode.window.showErrorMessage('没有可应用的优化建议');
        return;
      }

      if (state.lastSelectionInfo) {
        vscode.workspace.openTextDocument(vscode.Uri.parse(state.lastSelectionInfo.documentUri)).then(doc => {
          vscode.window.showTextDocument(doc).then(editor => {
            editor.selection = state.lastSelectionInfo!.selection;
            editor.edit(editBuilder => {
              editBuilder.replace(state.lastSelectionInfo!.selection, state.optimizedCode || '');
            }).then(success => {
              if (success) {
                vscode.window.showInformationMessage('已应用优化建议');
              }
            });
          });
        });
      } else {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          vscode.window.showInformationMessage('请先返回到代码编辑器');
          return;
        }

        editor.edit(editBuilder => {
          editBuilder.replace(editor.selection, state.optimizedCode || '');
        }).then(success => {
          if (success) {
            vscode.window.showInformationMessage('已应用优化建议');
          }
        });
      }
    })
  ];

  context.subscriptions.push(...commands);
}

// 停用函数
export function deactivate() {
  const panelManager = PanelManager.instance;
  
  if (panelManager.currentQuestionPanel) {
    panelManager.currentQuestionPanel.dispose();
    panelManager.currentQuestionPanel = null;
  }

  if (panelManager.currentResultPanel) {
    panelManager.currentResultPanel.dispose();
    panelManager.currentResultPanel = null;
  }
}
