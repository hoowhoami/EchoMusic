<script setup lang="ts">
import {
  BARRAGE_MAX_LENGTH,
  COMMENT_MAX_LENGTH,
  countCommentCharacters,
  isBarrageComment,
} from '@/utils/commentLimits';
import {
  COMMENT_IMAGE_MAX_COUNT,
  prepareCommentImage,
  type CommentImageDraft,
} from '@/utils/commentImages';
import { handleComposerKeydown } from '@/utils/composerKeyboard';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { CommentSendResource } from '@/api/comment';
import { useUserStore } from '@/stores/user';
import { useToastStore } from '@/stores/toast';
import { useCommentSubmission } from '@/composables/useCommentSubmission';
import Button from '@/components/ui/Button.vue';
import { iconImage, iconX } from '@/icons';

const props = defineProps<{
  resource: CommentSendResource;
  label?: string;
  variant?: 'barrage';
  submitRequest?: () => Promise<void>;
}>();
const emit = defineEmits<{ sent: [content: string] }>();
const user = useUserStore();
const toastStore = useToastStore();
const content = defineModel<string>('content', { default: '' });
const sending = defineModel<boolean>('sending', { default: false });
const images = ref<CommentImageDraft[]>([]);
const imageBusy = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const maxImages = COMMENT_IMAGE_MAX_COUNT;
const limit = computed(() =>
  isBarrageComment(props.resource.type) ? BARRAGE_MAX_LENGTH : COMMENT_MAX_LENGTH,
);
const count = computed(() => countCommentCharacters(content.value));
const overLimit = computed(() => count.value > limit.value);
const available = computed(() =>
  Boolean(isBarrageComment(props.resource.type) ? props.resource.hash : props.resource.id),
);
const hasImages = computed(() => props.variant !== 'barrage' && images.value.length > 0);
const canSend = computed(
  () =>
    !overLimit.value &&
    !sending.value &&
    !imageBusy.value &&
    Boolean(content.value.trim() || hasImages.value) &&
    available.value &&
    user.isLoggedIn,
);
const { submit: submitDefault } = useCommentSubmission({
  resource: () => props.resource,
  content,
  sending,
  sent: (text) => emit('sent', text),
  images,
});

// 切换评论资源或卸载时，使正在读取中的图片结果失效
const resourceKey = computed(() =>
  JSON.stringify([props.resource.type, props.resource.id ?? '', props.resource.hash ?? '']),
);
let imageGeneration = 0;
watch(
  resourceKey,
  () => {
    imageGeneration += 1;
    imageBusy.value = false;
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => {
  imageGeneration += 1;
});

function pickImages() {
  if (props.variant === 'barrage' || sending.value || imageBusy.value) return;
  if (images.value.length >= maxImages) {
    toastStore.warning(`最多添加 ${maxImages} 张图片`);
    return;
  }
  fileInputRef.value?.click();
}

async function handleFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = '';
  if (files.length === 0 || props.variant === 'barrage') return;
  const room = maxImages - images.value.length;
  if (room <= 0) {
    toastStore.warning(`最多添加 ${maxImages} 张图片`);
    return;
  }
  if (files.length > room) {
    toastStore.warning(`最多添加 ${maxImages} 张图片，已选择前 ${room} 张`);
  }
  const generation = imageGeneration;
  imageBusy.value = true;
  try {
    for (const file of files.slice(0, room)) {
      try {
        const draft = await prepareCommentImage(file);
        if (generation !== imageGeneration) return;
        if (images.value.length >= maxImages) break;
        images.value.push(draft);
      } catch (error) {
        if (generation !== imageGeneration) return;
        toastStore.warning(error instanceof Error ? error.message : '图片读取失败');
      }
    }
  } finally {
    if (generation === imageGeneration) imageBusy.value = false;
  }
}

function removeImage(id: string) {
  if (sending.value) return;
  const index = images.value.findIndex((image) => image.id === id);
  if (index >= 0) images.value.splice(index, 1);
}

async function submit() {
  if (props.submitRequest) await props.submitRequest();
  else await submitDefault();
}
</script>

<template>
  <form
    class="comment-composer no-drag"
    :class="{ 'is-barrage': variant === 'barrage' }"
    @submit.prevent="submit"
  >
    <template v-if="variant === 'barrage'">
      <textarea
        @keydown="handleComposerKeydown($event, submit)"
        aria-description="Enter 发送，Shift + Enter 换行"
        v-model="content"
        :aria-invalid="overLimit"
        :disabled="sending || !available"
        :rows="3"
        :aria-label="label || '发表评论'"
        :placeholder="user.isLoggedIn ? label || '写下你的评论…' : '登录后即可发送'"
      />
      <div class="composer-footer">
        <span class="composer-count" :class="{ 'is-over-limit': overLimit }"
          >{{ count }} / {{ limit }}</span
        >
        <Button class="comment-send" type="submit" size="default" :disabled="!canSend">
          {{ sending ? '发送中…' : '发送' }}
        </Button>
      </div>
    </template>

    <template v-else>
      <div v-if="images.length" class="composer-images">
        <div v-for="image in images" :key="image.id" class="composer-image-item">
          <img :src="image.previewUrl" alt="待发送图片" />
          <button
            type="button"
            class="composer-image-remove"
            :disabled="sending"
            aria-label="移除图片"
            @click="removeImage(image.id)"
          >
            <Icon :icon="iconX" width="12" height="12" />
          </button>
        </div>
        <span class="composer-image-count">{{ images.length }} / {{ maxImages }}</span>
      </div>
      <div class="composer-row">
        <input
          ref="fileInputRef"
          class="composer-file-input"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          hidden
          @change="handleFilesSelected"
        />
        <Button
          variant="unstyled"
          size="none"
          type="button"
          class="composer-image-pick"
          :disabled="
            sending || imageBusy || images.length >= maxImages || !available || !user.isLoggedIn
          "
          tooltip="添加图片"
          aria-label="添加图片"
          @click="pickImages"
        >
          <Icon :icon="iconImage" width="17" height="17" />
        </Button>
        <textarea
          @keydown="handleComposerKeydown($event, submit)"
          aria-description="Enter 发送，Shift + Enter 换行"
          v-model="content"
          :aria-invalid="overLimit"
          :disabled="sending || !available"
          :rows="1"
          :aria-label="label || '发表评论'"
          :placeholder="user.isLoggedIn ? label || '写下你的评论…' : '登录后即可发送'"
        />
        <span class="composer-count" :class="{ 'is-over-limit': overLimit }"
          >{{ count }} / {{ limit }}</span
        >
        <Button class="comment-send" type="submit" size="default" :disabled="!canSend">
          {{ sending ? '发送中…' : '发送' }}
        </Button>
      </div>
    </template>
  </form>
</template>

<style scoped>
.comment-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  flex-shrink: 0;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-elevated);
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.comment-composer:focus-within {
  border-color: color-mix(in srgb, var(--color-primary) 55%, var(--control-border));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 8%, transparent);
}
.composer-row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  min-width: 0;
}
textarea {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  resize: none;
  min-height: 32px;
  max-height: 112px;
  field-sizing: content;
  padding: 6px 4px;
  border: none;
  background: transparent;
  color: var(--text-main);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  user-select: text;
}
textarea::placeholder {
  color: var(--text-secondary);
  opacity: 1;
}
textarea:focus {
  outline: none;
}
.composer-image-pick {
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-item);
  color: var(--text-secondary);
}
.composer-image-pick:not(:disabled):hover {
  color: var(--text-main);
  background: var(--control-hover-bg);
}
.composer-images {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.composer-image-item {
  position: relative;
  width: 64px;
  height: 64px;
  flex-shrink: 0;
  overflow: hidden;
  border-radius: var(--radius-item);
  background: var(--control-muted-bg);
}
.composer-image-item img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.composer-image-remove {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.62);
  color: #ffffff;
  cursor: pointer;
}
.composer-image-remove:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.composer-image-count {
  margin-left: auto;
  color: var(--text-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.comment-send {
  flex-shrink: 0;
  min-width: 60px;
  font-weight: 600;
}
.is-barrage {
  align-items: stretch;
  gap: 12px;
}
.is-barrage textarea {
  width: 100%;
  min-height: 112px;
  max-height: 112px;
}
.composer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.composer-count {
  flex-shrink: 0;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.is-over-limit {
  color: #ef4444;
}
</style>
