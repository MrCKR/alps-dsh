/// <reference path="../colab/dsh-tools.d.ts" />
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { createRuntime } from '../runtime.ts'

type Runtime = ReturnType<typeof createRuntime>

const text = { type: 'string' }
const number = { type: 'number' }
const object = (properties: Record<string, unknown>, additionalProperties = true) => ({
  type: 'object',
  properties,
  additionalProperties,
})
const array = (items: Record<string, unknown>) => ({ type: 'array', items })
const renderJson = (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

/**
 * Builds Gemini image and video tool descriptors matching the web composer parameters.
 */
export function mediaToolDefinitions(runtime: Runtime): ToolDefinition[] {
  return [
    {
      name: 'gemini_image_generate',
      description: 'Generate or edit images via Gemini Web (matching all web composer parameters: aspectRatio, format image/gif, mode chat/task, and 1–4 local reference images for editing).',
      parameters: {
        prompt: { ...text, required: true, description: 'Image generation or editing prompt.' },
        aspectRatio: { type: 'string', enum: ['auto', '1:1', '9:16', '3:4', '4:3', '16:9'], description: 'Web Aspect ratio dropdown (default auto).' },
        format: { type: 'string', enum: ['image', 'gif'], description: 'Web Format dropdown: image (still, default) or gif (animated).' },
        mode: { type: 'string', enum: ['auto', 'chat', 'task'], description: 'Web route: chat (Hydrogen image tool), task (Neon Spark, required when imagePaths are given), or auto.' },
        imagePaths: { ...array(text), description: 'Optional 1–4 absolute local PNG/JPEG/WebP file paths for image-to-image editing.' },
        outputPath: { ...text, description: 'Optional absolute file path to copy the verified output image.' },
        profile: { ...text, description: 'Optional bound Chrome profile name.' },
      },
      output: {
        schema: object({
          path: text,
          downloadedPath: text,
          width: number,
          height: number,
          format: text,
          mode: text,
          aspectRatio: text,
          bytes: number,
        }),
        render: renderJson,
      },
      execute(args: any, exec: { signal?: AbortSignal }) {
        return runtime.generateImage({
          prompt: args?.prompt,
          ...(args?.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
          ...(args?.format !== undefined ? { format: args.format } : {}),
          ...(args?.mode !== undefined ? { mode: args.mode } : {}),
          ...(args?.imagePaths !== undefined ? { imagePaths: args.imagePaths } : {}),
          ...(args?.outputPath !== undefined ? { outputPath: args.outputPath } : {}),
          ...(args?.profile !== undefined ? { profile: args.profile } : {}),
        }, exec?.signal)
      },
    },
    {
      name: 'gemini_video_generate',
      description: 'Generate videos or animated GIFs via Gemini Web Veo (matching all web composer parameters: duration 10s/15s, aspectRatio 16:9/9:16, format video/gif, and 1–4 local first-frame/reference images).',
      parameters: {
        prompt: { ...text, required: true, description: 'Video generation prompt.' },
        duration: { type: 'string', enum: ['10s', '15s'], description: 'Web Duration dropdown: 10s (default) or 15s.' },
        aspectRatio: { type: 'string', enum: ['16:9', '9:16'], description: 'Web Aspect ratio dropdown: 16:9 (landscape, default) or 9:16 (portrait).' },
        format: { type: 'string', enum: ['video', 'gif'], description: 'Web Format dropdown: video (MP4 with native audio, default) or gif.' },
        imagePaths: { ...array(text), description: 'Optional 1–4 absolute local PNG/JPEG/WebP file paths for image-to-video / first-frame anchoring.' },
        outputPath: { ...text, description: 'Optional absolute file path to copy the verified MP4/GIF output.' },
        profile: { ...text, description: 'Optional bound Chrome profile name.' },
      },
      output: {
        schema: object({
          path: text,
          downloadedPath: text,
          width: number,
          height: number,
          durationSec: number,
          duration: text,
          aspectRatio: text,
          format: text,
          bytes: number,
        }),
        render: renderJson,
      },
      execute(args: any, exec: { signal?: AbortSignal }) {
        return runtime.generateVideo({
          prompt: args?.prompt,
          ...(args?.duration !== undefined ? { duration: args.duration } : {}),
          ...(args?.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
          ...(args?.format !== undefined ? { format: args.format } : {}),
          ...(args?.imagePaths !== undefined ? { imagePaths: args.imagePaths } : {}),
          ...(args?.outputPath !== undefined ? { outputPath: args.outputPath } : {}),
          ...(args?.profile !== undefined ? { profile: args.profile } : {}),
        }, exec?.signal)
      },
    },
  ]
}
