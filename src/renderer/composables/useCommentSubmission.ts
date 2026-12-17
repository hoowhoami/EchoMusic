import { computed, watch, onBeforeUnmount, type Ref } from 'vue';
import { sendComment, uploadCommentImage, type CommentSendResource } from '@/api/comment';
import type { CommentImageUpload } from '@/models/comment';
import type { CommentImageDraft } from '@/utils/commentImages';
import {
  BARRAGE_MAX_LENGTH,
  COMMENT_MAX_LENGTH,
  countCommentCharacters,
  isBarrageComment,
} from '@/utils/commentLimits';
import { captureUserSession, userSessionSources } from '@/utils/userSession';
import { useUserStore } from '@/stores/user';
import { useToastStore } from '@/stores/toast';

/** 弹幕由外层控件持有此状态，验证码临时卸载输入框不会中断发送归属。 */
export function useCommentSubmission(options: {
  resource: () => CommentSendResource;
  content: Ref<string>;
  sending: Ref<boolean>;
  sent: (text: string) => void;
  /** 普通评论可选的待发送图片草稿（弹幕不启用） */
  images?: Ref<CommentImageDraft[]>;
}) {
  const user = useUserStore();
  const toast = useToastStore();
  const { content, sending, images } = options;
  const key = computed(() =>
    JSON.stringify([
      options.resource().type,
      options.resource().id ?? '',
      options.resource().hash ?? '',
    ]),
  );
  const available = computed(() =>
    Boolean(
      isBarrageComment(options.resource().type) ? options.resource().hash : options.resource().id,
    ),
  );
  const overLimit = computed(
    () =>
      countCommentCharacters(content.value) >
      (isBarrageComment(options.resource().type) ? BARRAGE_MAX_LENGTH : COMMENT_MAX_LENGTH),
  );
  let generation = 0;
  let disposed = false;
  watch(
    [key, ...userSessionSources(user)],
    () => {
      generation++;
      content.value = '';
      sending.value = false;
      if (images) images.value = [];
    },
    { flush: 'sync' },
  );
  onBeforeUnmount(() => {
    disposed = true;
    generation++;
  });
  async function submit() {
    const resource = { ...options.resource() };
    const barrage = isBarrageComment(resource.type);
    const draft = content.value;
    const text = content.value.trim();
    const draftImages = !barrage && images ? [...images.value] : [];
    if (
      disposed ||
      overLimit.value ||
      sending.value ||
      (!text && draftImages.length === 0) ||
      !available.value
    )
      return;
    if (!user.isLoggedIn) {
      toast.show('请先登录后再发送', 'warning');
      return;
    }
    const startedKey = key.value;
    const requestGeneration = ++generation;
    const isSessionCurrent = captureUserSession(user);
    const isCurrent = () =>
      !disposed &&
      requestGeneration === generation &&
      startedKey === key.value &&
      isSessionCurrent();
    sending.value = true;
    try {
      const uploadedImages: CommentImageUpload[] = [];
      for (const image of draftImages) {
        if (image.remote?.url) {
          uploadedImages.push({ ...image.remote });
          continue;
        }
        const url = await uploadCommentImage({
          imgFile: image.dataUrl,
          width: image.width,
          height: image.height,
        });
        if (!isCurrent()) return;
        image.remote = {
          url,
          width: image.width,
          height: image.height,
          mark: 1,
          scalable: true,
        };
        uploadedImages.push(image.remote);
      }
      if (!isCurrent()) return;
      await sendComment(resource, text, uploadedImages);
      if (!isCurrent()) return;
      toast.show('已提交，展示结果以平台审核为准', 'success');
      if (content.value === draft) content.value = '';
      if (images && draftImages.length > 0) {
        const currentImages = images.value;
        const unchanged =
          currentImages.length === draftImages.length &&
          currentImages.every((image, index) => image === draftImages[index]);
        if (unchanged) images.value = [];
      }
      options.sent(text);
    } catch (error) {
      if (isCurrent())
        toast.show(error instanceof Error ? error.message : '发送失败，请稍后重试', 'danger');
    } finally {
      if (isCurrent()) sending.value = false;
    }
  }
  return { submit };
}
