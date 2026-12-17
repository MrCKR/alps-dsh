import type { ColabTemplateKind } from './types.ts'

export type TemplateOptions = {
  kind: ColabTemplateKind
  webhookURL?: string
  autoDisconnect?: boolean
  mountDrive?: boolean
  downloadOutput?: boolean
  packages?: string
  runId?: string
  runName?: string
}

const titles: Record<ColabTemplateKind, string> = {
  probe: 'Colab 通用训练探针（免穿透 + 可选 Webhook）',
  lora: 'HuggingFace / Unsloth LoRA 微调模板（Drive 断点续训 + 防烧算力）',
  pytorch: 'PyTorch 通用训练模板（AMP 混合精度 + Checkpoint + 监控）',
}

export function parsePackages(raw?: string): string[] {
  if (!raw) return []
  return raw
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean)
}

function packageInstallBlock(packages?: string): string {
  const list = parsePackages(packages)
  if (!list.length) return ''
  return `import subprocess, sys
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", *${JSON.stringify(list)}])
`
}

function preamble(options: TemplateOptions): string {
  const url = options.webhookURL || 'http://127.0.0.1:17869/v1/colab/heartbeat'
  const runIdExpr = options.runId
    ? JSON.stringify(options.runId)
    : `os.environ.get("ALPS_COLAB_RUN_ID", f"colab-{int(time.time())}")`
  const runNameExpr = options.runName
    ? JSON.stringify(options.runName)
    : `os.environ.get("ALPS_COLAB_RUN_NAME", "Colab Training Run")`
  const mountBlock = options.mountDrive === false
    ? `DRIVE_MOUNTED = False
CKPT_DIR = "/content/checkpoints"`
    : `from google.colab import drive
if not os.path.exists("/content/drive/MyDrive"):
    drive.mount("/content/drive")
DRIVE_MOUNTED = os.path.exists("/content/drive/MyDrive")
CKPT_DIR = "/content/drive/MyDrive/colab_checkpoints" if DRIVE_MOUNTED else "/content/checkpoints"`

  return `${packageInstallBlock(options.packages)}import glob, json, math, os, shutil, subprocess, sys, threading, time, traceback, urllib.request
${mountBlock}
os.makedirs(CKPT_DIR, exist_ok=True)

# 若使用 Colab 后台执行（关掉网页标签）且开启公网隧道，请填隧道地址及从 DSH 复制的 Key；留空则由浏览器直接读取 ALPS_COLAB_TELEMETRY
COLAB_WEBHOOK_URL = os.environ.get("COLAB_WEBHOOK_URL", "")  # 例: ${url}
COLAB_API_KEY = os.environ.get("COLAB_API_KEY", "")
RUN_ID = ${runIdExpr}
RUN_NAME = ${runNameExpr}
AUTO_DISCONNECT = ${options.autoDisconnect ? 'True' : 'False'}
DOWNLOAD_OUTPUT = ${options.downloadOutput ? 'True' : 'False'}

class AlpsColabReporter:
    def __init__(self, interval=30):
        self.interval = interval
        self.state = {"status": "running", "driveMounted": DRIVE_MOUNTED, "checkpointPath": CKPT_DIR}
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._loop, daemon=True)

    def _hw(self):
        info = {"gpu": "CPU", "gpuUtil": 0, "vramUsedMB": 0, "vramTotalMB": 0}
        try:
            out = subprocess.check_output(
                ["nvidia-smi", "--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
                text=True, timeout=3,
            ).strip().splitlines()[0]
            name, util, used, total = [p.strip() for p in out.split(",")]
            info = {"gpu": name, "gpuUtil": float(util), "vramUsedMB": float(used), "vramTotalMB": float(total)}
        except Exception:
            pass
        try:
            _, _, free = shutil.disk_usage("/content")
            info["diskFreeGB"] = round(free / (1024 ** 3), 2)
        except Exception:
            pass
        return info

    def update(self, **kwargs):
        with self._lock:
            for k, v in kwargs.items():
                if isinstance(v, float) and not math.isfinite(v):
                    self.state[k] = "NaN"
                else:
                    self.state[k] = v

    def emit(self, status=None, tb=None):
        with self._lock:
            payload = {"id": RUN_ID, "name": RUN_NAME, "reportedAt": int(time.time() * 1000), **self._hw(), **self.state}
            if status:
                payload["status"] = status
            if tb:
                payload["traceback"] = "\\n".join(tb.splitlines()[-30:])[-4000:]
        line = json.dumps(payload, ensure_ascii=False)
        print(f"ALPS_COLAB_TELEMETRY:{line}", flush=True)
        if COLAB_WEBHOOK_URL and COLAB_API_KEY:
            req = urllib.request.Request(
                COLAB_WEBHOOK_URL,
                data=line.encode("utf-8"),
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {COLAB_API_KEY}"},
                method="POST",
            )
            try:
                urllib.request.urlopen(req, timeout=5).close()
            except Exception:
                pass

    def _loop(self):
        while not self._stop.wait(self.interval):
            self.emit()

    def start(self):
        self.emit("running")
        self._thread.start()
        return self

    def finish(self, ok=True, tb=None):
        self._stop.set()
        self.emit("completed" if ok else "crashed", tb=tb)
        if DOWNLOAD_OUTPUT and ok:
            try:
                archive = shutil.make_archive("/content/colab_output", "zip", CKPT_DIR)
                from google.colab import files
                files.download(archive)
            except Exception:
                pass
        if AUTO_DISCONNECT:
            try:
                from google.colab import runtime
                runtime.unassign()
            except Exception:
                pass

reporter = AlpsColabReporter(interval=30).start()
`
}

/**
 * Generates ready-to-paste Python monitoring probes and fault-tolerant Colab training templates.
 */
export function generateColabTemplate(options: TemplateOptions): { title: string; code: string } {
  const head = preamble(options)
  if (options.kind === 'probe') {
    const code = `${head}
# 将训练循环接入 reporter，或保留以下全局异常保护
_prev_hook = sys.excepthook
def _alps_excepthook(exc_type, exc_value, exc_tb):
    reporter.finish(ok=False, tb="".join(traceback.format_exception(exc_type, exc_value, exc_tb)))
    _prev_hook(exc_type, exc_value, exc_tb)
sys.excepthook = _alps_excepthook

# 在你的训练循环中按 step 更新：
# reporter.update(epoch=1, totalEpochs=3, step=step, totalSteps=total, loss=float(loss), lr=float(lr), checkpointPath=CKPT_DIR, checkpointAt=int(time.time()*1000))
# 训练正常结束后调用：
# reporter.finish(ok=True)
`
    return { title: titles.probe, code }
  }

  if (options.kind === 'lora') {
    const code = `${head}
# 1. 将数据集从 Google Drive 复制到 /content/local_dataset（避免 A100/L4 被 Drive I/O 卡住）
DRIVE_DATA = "/content/drive/MyDrive/dataset.jsonl"
LOCAL_DATA = "/content/local_dataset.jsonl"
if DRIVE_MOUNTED and os.path.exists(DRIVE_DATA) and not os.path.exists(LOCAL_DATA):
    shutil.copy2(DRIVE_DATA, LOCAL_DATA)

# 2. 挂载 HuggingFace TrainerCallback
try:
    from transformers import TrainerCallback
except ImportError:
    TrainerCallback = object

class AlpsTrainerCallback(TrainerCallback):
    def on_log(self, args, state, control, logs=None, **kwargs):
        logs = logs or {}
        reporter.update(
            epoch=round(float(state.epoch or 0), 2),
            totalEpochs=args.num_train_epochs,
            step=state.global_step,
            totalSteps=state.max_steps,
            loss=logs.get("loss"),
            valLoss=logs.get("eval_loss"),
            lr=logs.get("learning_rate"),
            gradNorm=logs.get("grad_norm"),
        )
    def on_save(self, args, state, control, **kwargs):
        reporter.update(checkpointPath=f"{args.output_dir}/checkpoint-{state.global_step}", checkpointAt=int(time.time() * 1000))

# 3. 查找最新断点并运行训练（支持中断后自动续训）
ckpts = sorted(glob.glob(f"{CKPT_DIR}/checkpoint-*"), key=os.path.getmtime)
resume_ckpt = ckpts[-1] if ckpts else None

try:
    # 将你的 Trainer 初始化与调用放在此处，并传入 callbacks=[AlpsTrainerCallback()]
    # trainer.train(resume_from_checkpoint=resume_ckpt)
    print(f"Ready to train. Output: {CKPT_DIR}, resume_from_checkpoint={resume_ckpt}")
    reporter.finish(ok=True)
except Exception:
    reporter.finish(ok=False, tb=traceback.format_exc())
    raise
`
    return { title: titles.lora, code }
  }

  const code = `${head}
import torch

device = "cuda" if torch.cuda.is_available() else "cpu"
scaler = torch.cuda.amp.GradScaler(enabled=(device == "cuda"))
LAST_CKPT = os.path.join(CKPT_DIR, "last.pt")
BEST_CKPT = os.path.join(CKPT_DIR, "best.pt")

def save_checkpoint(path, state):
    tmp = f"{path}.tmp"
    torch.save(state, tmp)
    os.replace(tmp, path)
    reporter.update(checkpointPath=path, checkpointAt=int(time.time() * 1000))

try:
    start_epoch, best_loss = 0, float("inf")
    if os.path.exists(LAST_CKPT):
        ckpt = torch.load(LAST_CKPT, map_location=device)
        start_epoch = ckpt.get("epoch", 0) + 1
        best_loss = ckpt.get("best_loss", best_loss)
    total_epochs = 10
    for epoch in range(start_epoch, total_epochs):
        # 替换为你的实际前向、反向与 optimizer.step() 逻辑
        loss_val = 1.0 / (epoch + 1)
        reporter.update(epoch=epoch + 1, totalEpochs=total_epochs, step=(epoch + 1) * 100, totalSteps=total_epochs * 100, loss=loss_val)
        save_checkpoint(LAST_CKPT, {"epoch": epoch, "best_loss": min(best_loss, loss_val)})
        if loss_val < best_loss:
            best_loss = loss_val
            save_checkpoint(BEST_CKPT, {"epoch": epoch, "best_loss": best_loss})
    reporter.finish(ok=True)
except Exception:
    reporter.finish(ok=False, tb=traceback.format_exc())
    raise
`
  return { title: titles.pytorch, code }
}

/**
 * Wraps user-provided training code with pip installation, telemetry probe, Drive/download output, and auto-disconnect.
 */
export function buildLaunchScript(options: TemplateOptions & { code?: string }): string {
  const trimmed = options.code?.trim()
  if (!trimmed) return generateColabTemplate(options).code
  if (trimmed.includes('ALPS_COLAB_TELEMETRY:')) {
    // A template loaded into the editor was generated before the run had an ID.
    const identity = options.runId ? `import os\nos.environ["ALPS_COLAB_RUN_ID"] = ${JSON.stringify(options.runId)}\nos.environ["ALPS_COLAB_RUN_NAME"] = ${JSON.stringify(options.runName ?? '')}\n` : ''
    return `${packageInstallBlock(options.packages)}${identity}${trimmed}`
  }
  const head = preamble(options)
  return `${head}
_ALPS_USER_CODE = ${JSON.stringify(trimmed)}
try:
    exec(compile(_ALPS_USER_CODE, "colab_train.py", "exec"), globals())
    reporter.finish(ok=True)
except Exception:
    reporter.finish(ok=False, tb=traceback.format_exc())
    raise
`
}
