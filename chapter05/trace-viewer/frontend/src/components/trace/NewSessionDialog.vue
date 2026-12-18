<template>
  <el-dialog
    :model-value="visible"
    title="发起新的 Agent 对话并实时监控轨迹"
    width="520px"
    @close="emit('close')"
  >
    <el-form label-position="top">
      <el-form-item label="运行模式">
        <el-radio-group v-model="decider">
          <el-radio-button value="mock">Mock 离线脚本</el-radio-button>
          <el-radio-button value="real" :disabled="!hasApiKey">Real 真模型（人审）</el-radio-button>
          <el-radio-button value="auto" :disabled="!hasApiKey">Auto 真模型（自批）</el-radio-button>
        </el-radio-group>
        <div v-if="!hasApiKey" class="form-hint">
          未检测到 DEEPSEEK_API_KEY 环境变量，真模型模式已禁用，可先运行 Mock 模式。
        </div>
        <div v-if="decider === 'auto'" class="risk-hint">
          提示：Auto 模式将自动批准工作区内的写入与测试执行操作。
        </div>
      </el-form-item>

      <el-form-item label="关联任务">
        <el-select v-model="taskId" class="full-w" :clearable="decider !== 'mock'" placeholder="留空 = 自由对话（直接与 DeepSeek 聊天，不挂预制任务）">
          <el-option
            v-for="t in tasks"
            :key="t.taskId"
            :label="`${t.taskId}（${t.displayName}）`"
            :value="t.taskId"
          />
        </el-select>
        <div v-if="decider !== 'mock'" class="form-hint">
          提示：点击下拉框右侧 × 清空任务，即可发起任意自由对话（走 --no-route，不限制预制任务）。
        </div>
      </el-form-item>

      <el-form-item v-if="decider === 'mock'" label="Mock 审批策略">
        <el-checkbox v-model="mockAutoApprove">
          开启预授权自动审批（跑完完整多步轨迹，不在首个审批停顿）
        </el-checkbox>
      </el-form-item>

      <el-form-item label="对话提示词">
        <el-input
          v-model="prompt"
          type="textarea"
          :rows="3"
          maxlength="4000"
          show-word-limit
          placeholder="输入要让 Codebase Agent 执行的任务或问题..."
        />
      </el-form-item>
    </el-form>

    <template #footer>
      <el-button @click="emit('close')">取消</el-button>
      <el-button type="primary" :loading="submitting" @click="handleSubmit">
        启动并监控
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import type { RunRequestPayload, TaskOption } from '@/types/trace';

interface Props {
  visible: boolean;
  tasks: TaskOption[];
  hasApiKey: boolean;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submit', payload: RunRequestPayload): void;
}>();

const decider = ref<'mock' | 'real' | 'auto'>('mock');
const taskId = ref<string>('understand-login');
const mockAutoApprove = ref<boolean>(false);
const prompt = ref<string>('阅读 1_login_demo 仓库，梳理登录链路并输出说明文档。');
const submitting = ref(false);

watch(
  () => props.visible,
  (open) => {
    if (open && props.tasks.length > 0 && !taskId.value) {
      taskId.value = props.tasks[0].taskId;
    }
  },
);

function handleSubmit(): void {
  const cleanPrompt = prompt.value.trim();
  if (!cleanPrompt) {
    ElMessage.warning('请输入提示词');
    return;
  }
  if (decider.value === 'mock' && !taskId.value) {
    ElMessage.warning('Mock 模式必须选择一个任务');
    return;
  }
  const payload: RunRequestPayload = {
    prompt: cleanPrompt,
    taskId: taskId.value || undefined,
    decider: decider.value,
    autoApprove: decider.value === 'mock' ? mockAutoApprove.value : undefined,
  };
  emit('submit', payload);
}
</script>

<style scoped>
.full-w {
  width: 100%;
}

.form-hint {
  margin-top: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.risk-hint {
  margin-top: 6px;
  font-size: 12px;
  color: #b45309;
}
</style>
