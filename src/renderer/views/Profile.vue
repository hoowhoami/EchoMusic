<script setup lang="ts">
import { vTooltip } from '@/components/ui/tooltip';
import { watchUserSession } from '@/utils/watchUserSession';

import RollingNumber from '@/components/ui/RollingNumber.vue';

defineOptions({ name: 'profile' });
import { computed, onMounted, onUnmounted, reactive, ref, toRaw, watch } from 'vue';
import { captureUserSession } from '@/utils/userSession';
import { useRouter } from 'vue-router';
import { useUserStore } from '@/stores/user';
import { useLoginDeviceStore, type LoginDeviceSession } from '@/stores/loginDevices';
import Button from '@/components/ui/Button.vue';
import Tag from '@/components/ui/Tag.vue';
import CustomTabBar from '@/components/ui/CustomTabBar.vue';
import DatePicker from '@/components/ui/DatePicker.vue';
import Dialog from '@/components/ui/Dialog.vue';
import Drawer from '@/components/ui/Drawer.vue';
import DrawerHeader from '@/components/ui/DrawerHeader.vue';
import Input from '@/components/ui/Input.vue';
import Popover from '@/components/ui/Popover.vue';
import Select from '@/components/ui/Select.vue';
import Textarea from '@/components/ui/Textarea.vue';
import ContentBlacklistDialog from '@/components/profile/ContentBlacklistDialog.vue';
import ListeningPreferencesDialog from '@/components/profile/ListeningPreferencesDialog.vue';
import LogoutConfirmDialog from '@/components/profile/LogoutConfirmDialog.vue';
import AccountSwitcherDialog from '@/components/profile/AccountSwitcherDialog.vue';

import Avatar from '@/components/ui/Avatar.vue';
import UserAvatar from '@/components/profile/UserAvatar.vue';
import UserIdentityBadges from '@/components/profile/UserIdentityBadges.vue';
import UserIdentitySummary from '@/components/profile/UserIdentitySummary.vue';
import { getAccountIdentity, getUserIdentity, type UserIdentityBadge } from '@/utils/userIdentity';

import logger from '@/utils/logger';
import { useToastStore } from '@/stores/toast';
import {
  addUserFollow,
  deleteUserFollow,
  getBatchUnionVipinfo,
  getConceptListeningRank,
  getUserFans,
  getUserFollow,
  getUserFriends,
  getUserFollowMessages,
  getUserVisitors,
  sendUserFollowChat,
  type UpdateUserProfileParams,
} from '@/api/user';
import { normalizeCoverUrl } from '@/utils/cover';
import {
  iconChevronLeft,
  iconChevronRight,
  iconHeadphones,
  iconInfo,
  iconLogOut,
  iconMessageCircle,
  iconMinus,
  iconPencil,
  iconPlus,
  iconRefreshCw,
  iconDiamond,
  iconSmartphone,
  iconUser,
  iconUsers,
} from '@/icons';
import PageScrollContainer from '@/components/ui/PageScrollContainer.vue';
import {
  buildMembershipGrowth,
  buildProfileMemberships,
  getAccountVipStatus,
  getPrimaryVipBadge,
  parseBatchVipProducts,
  type AccountVipInfo as VipInfoState,
  type BatchVipProduct,
  type ProfileMembershipKind,
} from '@/utils/accountVip';
import {
  buildListeningRankGrowth,
  listeningRankHasNext,
  listeningRankLabels,
  listeningRankOwnPoints,
  listeningRankOwnRank,
  normalizeListeningRankPage,
  type ConceptListeningRankEntry,
  type ConceptListeningRankSummary,
} from '@/utils/listeningRank';
import { formatBirthdayForInput } from '../../shared/birthday';
import {
  formatAccountAge,
  formatListeningDuration,
  getListeningGrowthProgress,
} from '../../shared/profileStats';

interface DetailState {
  gender?: number;
  [key: string]: unknown;
}

const router = useRouter();
const userStore = useUserStore();
const loginDeviceStore = useLoginDeviceStore();
const toastStore = useToastStore();
const userInfo = computed(() => userStore.info);

const isLoading = ref(false);
const showContentBlacklist = ref(false);
const showListeningPreferences = ref(false);
const showAccountSwitcher = ref(false);
const showDeviceManager = ref(false);
const showKickConfirm = ref(false);
const pendingKickDevice = ref<LoginDeviceSession | null>(null);
const showProfileEditor = ref(false);
const showGradeDetail = ref(false);
const showMembershipGrowth = ref(false);
const membershipRefreshing = ref(false);
const batchVipProducts = ref<BatchVipProduct[]>([]);
let profileBusinessRequestSeq = 0;
const gradeLoading = ref(false);
const profileGradeLoading = ref(false);
const profileGrowth = computed(() => getListeningGrowthProgress(detail.value));
const listeningDuration = computed(() =>
  formatListeningDuration(detail.value.d_sec, detail.value.duration),
);
const accountAge = computed(() => formatAccountAge(detail.value.rtime));

interface ListeningRankBucket {
  entries: ConceptListeningRankEntry[];
  summary: ConceptListeningRankSummary | null;
  loaded: boolean;
  loading: boolean;
  error: string;
  page: number;
  requestedPage: number;
  lastCount: number;
  loadedAt: number;
  token: number;
}

const LISTENING_RANK_PAGE_SIZE = 30;
const LISTENING_RANK_CACHE_MS = 30_000;
const createListeningRankBucket = (): ListeningRankBucket => ({
  entries: [],
  summary: null,
  loaded: false,
  loading: false,
  error: '',
  page: 1,
  requestedPage: 1,
  lastCount: 0,
  loadedAt: 0,
  token: 0,
});
const listeningRankBuckets = reactive<ListeningRankBucket[]>([
  createListeningRankBucket(),
  createListeningRankBucket(),
  createListeningRankBucket(),
]);
const listeningRankCategory = ref(0);
const listeningRankActive = ref(false);
const listeningRankGrowthSummary = ref<ConceptListeningRankSummary | null>(null);
const loadProfileBusinessProducts = async () => {
  const userId = String(userStore.info?.userid ?? '');
  if (!userId || disposed) return;
  const isCurrent = captureProfileScope();
  const sequence = ++profileBusinessRequestSeq;
  try {
    const response = await getBatchUnionVipinfo([userId]);
    if (!isCurrent() || sequence !== profileBusinessRequestSeq) return;
    batchVipProducts.value = parseBatchVipProducts(response, userId);
  } catch (error) {
    if (!isCurrent() || sequence !== profileBusinessRequestSeq) return;
    batchVipProducts.value = [];
    logger.warn('Profile', 'Load membership payment products failed:', error);
  }
};
const openGradeDetail = async () => {
  if (!userStore.isLoggedIn || disposed || gradeLoading.value) return;
  const isCurrent = captureProfileScope();
  showGradeDetail.value = true;
  activateListeningRank();
  gradeLoading.value = true;
  try {
    await userStore.fetchGradeInfo();
  } finally {
    if (isCurrent()) gradeLoading.value = false;
  }
};
const isSavingProfile = ref(false);
const isUploadingAvatar = ref(false);
const avatarInput = ref<HTMLInputElement | null>(null);

type EditableGender = 0 | 1 | 2;
const PROFILE_SIGNATURE_LIMIT = 100;

const profileForm = reactive({
  nickname: '',
  sex: 2 as EditableGender,
  birthday: '',
  signature: '',
  province: '',
  city: '',
});
const profileSignatureOverLimit = computed(
  () => profileForm.signature.length > PROFILE_SIGNATURE_LIMIT,
);

const genderOptions = [
  { label: '女', value: 0 },
  { label: '男', value: 1 },
  { label: '保密', value: 2 },
];

type SocialTabKey = 'follow' | 'friends' | 'fans' | 'visitors';
type RawRecord = Record<string, unknown>;

interface SocialUser {
  key: string;
  userId: string;
  canMessage: boolean;
  nickname: string;
  avatar: string;
  identityIcon: string;
  identityLabel: string;
  badges: UserIdentityBadge[];
  description: string;
  meta: string;
  friendAction: 'follow' | 'unfollow' | '';
  raw: RawRecord;
}

interface ChatMessage {
  id: string;
  text: string;
  imageUrl: string;
  time: string;
  isSelf: boolean;
  nickname: string;
  avatar: string;
  type: number;
  raw: RawRecord;
}

const socialTabs: Array<{ key: SocialTabKey; label: string; empty: string }> = [
  { key: 'friends', label: '好友', empty: '暂无好友记录' },
  { key: 'follow', label: '关注', empty: '暂无关注记录' },
  { key: 'fans', label: '粉丝', empty: '暂无粉丝记录' },
  { key: 'visitors', label: '访客', empty: '暂无访客记录' },
];

const today = new Date();
const birthdayMax = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
  today.getDate(),
).padStart(2, '0')}`;

// 提取详细信息
const detail = computed<DetailState>(
  () => (userInfo.value?.extendsInfo?.detail as DetailState | undefined) || {},
);
const vipInfo = computed<VipInfoState>(
  () => (userInfo.value?.extendsInfo?.vip as VipInfoState | undefined) || {},
);
const vipStatus = computed(() => getAccountVipStatus(vipInfo.value));
const primaryVipBadge = computed(() => getPrimaryVipBadge(vipStatus.value));
const userIdentity = computed(() => getAccountIdentity(userInfo.value));
const visitorCount = computed(() => {
  const value = detail.value.hvisitors ?? 0;
  const count = Number(value);
  return Number.isFinite(count) ? count : 0;
});
const rawFollowCount = computed(() => {
  const value = detail.value.follows ?? detail.value.follow_count ?? 0;
  const count = Number(value);
  return Number.isFinite(count) ? count : 0;
});
const rawFriendCount = computed(() => {
  const value = detail.value.friends ?? detail.value.friend_count ?? 0;
  const count = Number(value);
  return Number.isFinite(count) ? count : 0;
});

const socialDrawerOpen = ref(false);
const activeSocialTab = ref<SocialTabKey>('friends');
const socialUsers = reactive<Record<SocialTabKey, SocialUser[]>>({
  follow: [],
  friends: [],
  fans: [],
  visitors: [],
});
const socialLoading = reactive<Record<SocialTabKey, boolean>>({
  follow: false,
  friends: false,
  fans: false,
  visitors: false,
});
const socialLoaded = reactive<Record<SocialTabKey, boolean>>({
  follow: false,
  friends: false,
  fans: false,
  visitors: false,
});
const followCountAdjustment = ref(0);
const friendCountAdjustment = ref(0);
const followCount = computed(() =>
  socialLoaded.follow
    ? socialUsers.follow.length
    : Math.max(0, rawFollowCount.value + followCountAdjustment.value),
);
const friendCount = computed(() =>
  socialLoaded.friends
    ? socialUsers.friends.length
    : Math.max(0, rawFriendCount.value + friendCountAdjustment.value),
);
interface ConfirmedFollow {
  user: SocialUser;
  following: boolean;
  mutual: boolean;
  tabs: Set<SocialTabKey>;
}
// 保留写接口确认的关系，直到各列表接口返回一致的状态。
const confirmedFollows = new Map<string, ConfirmedFollow>();
const socialFollowPending = reactive(new Set<string>());
const socialListRequests: Partial<Record<SocialTabKey, Promise<boolean>>> = {};
const socialError = reactive<Record<SocialTabKey, string>>({
  follow: '',
  friends: '',
  fans: '',
  visitors: '',
});
const socialChatTarget = ref<SocialUser | null>(null);
const socialChatMessages = ref<ChatMessage[]>([]);
const socialChatLoading = ref(false);
const socialChatSending = ref(false);
const socialChatDraft = ref('');
const socialChatTag = ref('');
const SOCIAL_CHAT_TEXT_LIMIT = 200;
const socialChatDraftLength = computed(() => socialChatDraft.value.length);
const socialChatDraftOverLimit = computed(
  () => socialChatDraftLength.value > SOCIAL_CHAT_TEXT_LIMIT,
);
const sentChatMessageIds = reactive<Set<string>>(new Set());

let profileGeneration = 0;
let disposed = false;
let chatGeneration = 0;
let chatRequestSequence = 0;
let profileLoadSequence = 0;
let chatRefreshTimer: number | null = null;
const socialUserScopes = new WeakMap<SocialUser, () => boolean>();

const captureProfileScope = () => {
  const generation = profileGeneration;
  const isCurrentSession = captureUserSession(userStore);
  return () => !disposed && generation === profileGeneration && isCurrentSession();
};

const isCurrentSocialUser = (item: SocialUser) =>
  userStore.isLoggedIn && Boolean(socialUserScopes.get(toRaw(item))?.());

const cancelChatRefresh = () => {
  if (chatRefreshTimer !== null) window.clearTimeout(chatRefreshTimer);
  chatRefreshTimer = null;
};

const resetChat = () => {
  chatGeneration++;
  chatRequestSequence++;
  cancelChatRefresh();
  socialChatTarget.value = null;
  socialChatMessages.value = [];
  socialChatDraft.value = '';
  socialChatTag.value = '';
  socialChatLoading.value = false;
  socialChatSending.value = false;
  sentChatMessageIds.clear();
};

const captureChatScope = (target: SocialUser) => {
  const generation = chatGeneration;
  const isCurrentProfile = captureProfileScope();
  return () =>
    isCurrentProfile() &&
    userStore.isLoggedIn &&
    generation === chatGeneration &&
    target.userId === socialChatTarget.value?.userId;
};

const resetProfileState = () => {
  profileGeneration++;
  profileLoadSequence++;
  resetChat();
  socialDrawerOpen.value = false;
  socialFollowPending.clear();
  confirmedFollows.clear();
  followCountAdjustment.value = 0;
  friendCountAdjustment.value = 0;
  for (const { key } of socialTabs) {
    socialUsers[key] = [];
    socialLoading[key] = false;
    socialLoaded[key] = false;
    socialError[key] = '';
    delete socialListRequests[key];
  }
  isLoading.value = false;
  isSavingProfile.value = false;
  isUploadingAvatar.value = false;
  gradeLoading.value = false;
  profileGradeLoading.value = false;
  showProfileEditor.value = false;
  showGradeDetail.value = false;
  showMembershipGrowth.value = false;
  membershipRefreshing.value = false;
  batchVipProducts.value = [];
  profileBusinessRequestSeq++;
  resetListeningRankState();
  showDeviceManager.value = false;
  showKickConfirm.value = false;
  pendingKickDevice.value = null;
  showLogoutConfirm.value = false;
  showContentBlacklist.value = false;
  showListeningPreferences.value = false;
  showAccountSwitcher.value = false;
  Object.assign(profileForm, {
    nickname: '',
    sex: 2,
    birthday: '',
    signature: '',
    province: '',
    city: '',
  });
};

const PROFILE_MEMBERSHIP_DEFS: Array<{ kind: ProfileMembershipKind; label: string }> = [
  { kind: 'super', label: '超级VIP' },
  { kind: 'deluxe', label: '豪华VIP' },
  { kind: 'concept', label: '概念会员' },
  { kind: 'music', label: '畅听会员' },
];
const profileMembershipCards = computed(() => {
  const memberships = buildProfileMemberships(vipInfo.value, batchVipProducts.value);
  return PROFILE_MEMBERSHIP_DEFS.map((definition) => {
    const membership = memberships.find((entry) => entry.kind === definition.kind);
    return {
      kind: definition.kind,
      label: definition.label,
      active: Boolean(membership),
      annualLabel: membership?.annualLabel ?? '',
      annual: membership?.annual === true,
      paidLabel: membership?.paidLabel ?? '',
      expires: membership?.expires ?? '未开通',
      beginsAt: membership?.beginsAt ?? '--',
      expiresAt: membership?.expiresAt ?? '--',
    };
  });
});
const membershipGrowth = computed(() =>
  buildMembershipGrowth(vipInfo.value, batchVipProducts.value),
);
const membershipGrowthLabel = computed(() => {
  const growth = membershipGrowth.value;
  const grade = growth.membershipGrade >= 0 ? `Lv.${growth.membershipGrade}` : '—';
  const score = growth.membershipScore >= 0 ? growth.membershipScore.toLocaleString() : '—';
  return `概念版成长 ${grade} · ${score} 成长值`;
});
const refreshMembershipProfile = async () => {
  if (!userStore.isLoggedIn || disposed || membershipRefreshing.value) return;
  const isCurrent = captureProfileScope();
  membershipRefreshing.value = true;
  try {
    await Promise.allSettled([
      userStore.fetchUserInfo(),
      userStore.fetchGradeInfo(),
      loadProfileBusinessProducts(),
    ]);
  } finally {
    if (isCurrent()) membershipRefreshing.value = false;
  }
};

const gender = computed(() => {
  const g = detail.value?.gender;
  return g === 1 ? '男' : g === 0 ? '女' : '保密';
});

const editableGender = (): EditableGender => {
  const value = Number(detail.value?.gender);
  return value === 0 || value === 1 ? value : 2;
};

const currentSignature = () => String(detail.value?.descri ?? detail.value?.signature ?? '');

const syncProfileForm = () => {
  profileForm.nickname = String(userInfo.value?.nickname ?? '').trim();
  profileForm.sex = editableGender();
  profileForm.birthday = formatBirthdayForInput(detail.value?.birthday);
  profileForm.signature = currentSignature();
  profileForm.province = String(detail.value?.province ?? '').trim();
  profileForm.city = String(detail.value?.city ?? '').trim();
};

const openProfileEditor = () => {
  syncProfileForm();
  showProfileEditor.value = true;
};

const getProfileErrorMessage = (error: unknown, fallback: string) => {
  const response = (error as { response?: { body?: unknown } } | null)?.response;
  const body =
    response?.body && typeof response.body === 'object'
      ? (response.body as Record<string, unknown>)
      : undefined;
  const message = typeof body?.msg === 'string' ? body.msg.trim() : '';
  if (message) return message;
  const ownMessage = error instanceof Error ? error.message.trim() : '';
  return ownMessage && !ownMessage.startsWith('API Error:') ? ownMessage : fallback;
};

const saveProfile = async () => {
  if (!userStore.isLoggedIn || disposed || isSavingProfile.value) return;
  const isCurrent = captureProfileScope();

  const nickname = profileForm.nickname.trim();
  if (!nickname) {
    toastStore.warning('昵称不能为空');
    return;
  }
  if (profileSignatureOverLimit.value) {
    toastStore.warning(`个性签名最多 ${PROFILE_SIGNATURE_LIMIT} 个字符`);
    return;
  }

  const params: UpdateUserProfileParams = {};
  const currentNickname = String(userInfo.value?.nickname ?? '').trim();
  const currentBirthday = formatBirthdayForInput(detail.value?.birthday);
  const birthday = profileForm.birthday.trim();

  if (nickname !== currentNickname) params.nickname = nickname;
  if (profileForm.sex !== editableGender()) params.sex = profileForm.sex;
  if (birthday !== currentBirthday) {
    params.birthday = birthday;
  }
  if (profileForm.signature !== currentSignature()) params.signature = profileForm.signature;

  const province = profileForm.province.trim();
  const city = profileForm.city.trim();
  const currentProvince = String(detail.value?.province ?? '').trim();
  const currentCity = String(detail.value?.city ?? '').trim();
  if ((!province && currentProvince) || (!city && currentCity)) {
    toastStore.warning('当前接口暂不支持清空所在地区');
    return;
  }
  if (province && province !== currentProvince) params.province = province;
  if (city && city !== currentCity) params.city = city;

  if (Object.keys(params).length === 0) {
    toastStore.info('资料没有变化');
    return;
  }

  isSavingProfile.value = true;
  try {
    await userStore.updateProfile(params);
    if (!isCurrent()) return;
    showProfileEditor.value = false;
    toastStore.success('个人资料已更新');
  } catch (error) {
    if (!isCurrent()) return;
    logger.error('Profile', 'Update profile error:', error);
    toastStore.danger(getProfileErrorMessage(error, '个人资料保存失败，请稍后重试'));
  } finally {
    if (isCurrent()) isSavingProfile.value = false;
  }
};

const triggerAvatarPicker = () => {
  if (!isUploadingAvatar.value) avatarInput.value?.click();
};

const readFileAsDataUrl = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result)
        : reject(new Error('图片读取失败'));
    reader.onerror = () => reject(reader.error || new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });

const handleAvatarSelected = async (event: Event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !userStore.isLoggedIn || disposed || isUploadingAvatar.value) return;
  const isCurrent = captureProfileScope();

  const mime = file.type.toLowerCase();
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/gif']);
  const supportedExtensions = new Set(['jpg', 'jpeg', 'png', 'gif']);
  if ((mime && !supportedTypes.has(mime)) || (!mime && !supportedExtensions.has(extension))) {
    toastStore.warning('请选择 JPEG、PNG 或 GIF 图片');
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    toastStore.warning('头像图片不能超过 8 MB');
    return;
  }

  isUploadingAvatar.value = true;
  try {
    const dataUrl = await readFileAsDataUrl(file);
    if (!isCurrent()) return;
    const filename =
      mime === 'image/gif' || extension === 'gif'
        ? 'avatar.gif'
        : mime === 'image/png' || extension === 'png'
          ? 'avatar.png'
          : 'avatar.jpg';
    const result = await userStore.updateAvatar(dataUrl, filename);
    if (!isCurrent()) return;
    toastStore.success(
      result.reviewPending ? '头像已上传，正在审核中' : '头像已提交，审核完成后将正式生效',
    );
  } catch (error) {
    if (!isCurrent()) return;
    logger.error('Profile', 'Update avatar error:', error);
    toastStore.danger(getProfileErrorMessage(error, '头像上传失败，请稍后重试'));
  } finally {
    if (isCurrent()) isUploadingAvatar.value = false;
  }
};

const location = computed(() => {
  const p = detail?.value?.province || '';
  const c = detail?.value?.city || '';
  if (p && c) {
    return `${p} - ${c}`;
  }
  if (p) {
    return p;
  }
  if (c) {
    return c;
  }
  return '-';
});

const ipLocation = computed(() => {
  const value = detail.value?.loc;
  return typeof value === 'string' ? value.trim() : '';
});

const joinDeviceParts = (...parts: Array<string | number | undefined | null>) =>
  parts
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(', ');

const formatDeviceLoginType = (value?: string | number) => {
  const text = String(value ?? '').trim();
  if (text === '0') return '账号密码登录';
  if (text === '1') return '手机登录';
  if (text === '2') return '微信登录';
  if (text === '3') return 'QQ登录';
  if (text === '4') return '苹果登录';
  if (text === '5') return '微博登录';
  if (text === '6') return '扫码登录';
  return text ? `未知(${text})` : '未知';
};

const formatDeviceLocation = (value?: string | number) => {
  const parts = String(value ?? '')
    .split(/[\s,，/]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.at(-1) || '';
};

const formatDeviceTime = (value?: string | number) => {
  const text = String(value ?? '').trim();
  if (!text || text === '0') return '';

  const numeric = Number(text);
  const date =
    Number.isFinite(numeric) && /^\d+$/.test(text)
      ? new Date(text.length <= 10 ? numeric * 1000 : numeric)
      : new Date(text);
  if (Number.isNaN(date.getTime())) return text;

  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
};

const formatDeviceDetailLine = (device: LoginDeviceSession) =>
  joinDeviceParts(formatDeviceLoginType(device.loginType), device.platform);

const formatDeviceActivityLine = (device: LoginDeviceSession) => {
  const time = formatDeviceTime(device.activeTime || device.loginTime);
  const location = formatDeviceLocation(device.location);
  return joinDeviceParts(time ? `${time}` : '', location);
};

const loginDevices = computed(() => loginDeviceStore.devices);
const loginDeviceSummary = computed(() => {
  if (loginDeviceStore.loading && !loginDeviceStore.loaded) return '正在同步登录设备';
  if (loginDeviceStore.error && loginDevices.value.length === 0) return loginDeviceStore.error;
  if (loginDevices.value.length === 0) return '暂无登录设备记录';
  return `当前账号已登录 ${loginDevices.value.length} 台设备`;
});

const activeSocialTabMeta = computed(
  () => socialTabs.find((item) => item.key === activeSocialTab.value) ?? socialTabs[0],
);
const activeSocialUsers = computed(() => socialUsers[activeSocialTab.value]);
const isSocialBusy = computed(() => socialLoading[activeSocialTab.value]);
const socialTabLabels = computed(() => socialTabs.map((item) => item.label));
const activeSocialTabIndex = computed({
  get: () =>
    Math.max(
      0,
      socialTabs.findIndex((item) => item.key === activeSocialTab.value),
    ),
  set: (index: number) => {
    const tab = socialTabs[index]?.key;
    if (tab) selectSocialTab(tab);
  },
});

const isPlainRecord = (value: unknown): value is RawRecord =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const readSocialText = (...values: unknown[]) => {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
};

const readSocialNumber = (...values: unknown[]) => {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return 0;
};

const firstRecord = (...values: unknown[]) => values.find(isPlainRecord) as RawRecord | undefined;

const pickFromRecords = (records: RawRecord[], keys: string[]) => {
  for (const record of records) {
    for (const key of keys) {
      const value = record[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') return value;
    }
  }
  return undefined;
};

const unwrapPayload = (payload: unknown): unknown => {
  if (!isPlainRecord(payload)) return payload;
  const data = payload.data;
  return data !== undefined && data !== null ? data : payload;
};

const findFirstArray = (value: unknown, keys: string[], depth = 0): unknown[] => {
  if (Array.isArray(value)) return value;
  if (!isPlainRecord(value) || depth > 3) return [];

  for (const key of keys) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
    if (isPlainRecord(candidate)) {
      const nested = findFirstArray(candidate, keys, depth + 1);
      if (nested.length) return nested;
    }
  }

  return [];
};

const socialListKeys: Record<SocialTabKey, string[]> = {
  follow: ['lists', 'follow', 'follows', 'follow_list', 'list', 'users', 'items', 'data'],
  friends: ['friends', 'friend_list', 'list', 'lists', 'users', 'items', 'data'],
  fans: ['fans', 'fans_list', 'list', 'lists', 'users', 'items', 'data'],
  visitors: ['visitors', 'visitor_list', 'visit_list', 'list', 'lists', 'users', 'items', 'data'],
};

const formatSocialTime = (value: unknown) => {
  const text = readSocialText(value);
  if (!text) return '';

  const numeric = Number(text);
  const date =
    Number.isFinite(numeric) && /^\d+$/.test(text)
      ? new Date(text.length <= 10 ? numeric * 1000 : numeric)
      : new Date(text);
  if (Number.isNaN(date.getTime())) return text;

  const pad = (n: number) => n.toString().padStart(2, '0');
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return sameYear
    ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
        date.getMinutes(),
      )}`
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

const readSocialLabel = (...values: unknown[]) => {
  for (const value of values) {
    const text = readSocialText(value);
    if (!text || /^\d+$/.test(text)) continue;
    return text;
  }
  return '';
};

const resolveFollowMeta = (records: RawRecord[]) => {
  return readSocialLabel(
    pickFromRecords(records, [
      'source_desc',
      'identity_desc',
      'identity_name',
      'iden_desc',
      'auth_desc',
      'tag_name',
      'tag',
      'label',
      'category',
    ]),
  );
};

const resolveSocialMeta = (records: RawRecord[], tab: SocialTabKey, timeText: string) => {
  if (tab === 'follow') return resolveFollowMeta(records);
  if (tab === 'friends') return '互相关注';
  if (tab === 'fans') {
    return readSocialLabel(
      pickFromRecords(records, ['source_desc', 'identity_desc', 'identity_name', 'auth_desc']),
    );
  }
  return timeText ? `最近访问 ${timeText}` : '主页访客';
};

const socialTabFetcher: Record<SocialTabKey, () => Promise<unknown>> = {
  follow: () => getUserFollow(),
  friends: () => getUserFriends(),
  fans: () => getUserFans(),
  visitors: () => getUserVisitors(1),
};

const mapSocialUser = (item: unknown, index: number, tab: SocialTabKey): SocialUser | null => {
  if (!isPlainRecord(item)) return null;
  const nested = [
    item,
    firstRecord(item.user),
    firstRecord(item.profile),
    firstRecord(item.info),
    firstRecord(item.visitor),
    firstRecord(item.friend),
    firstRecord(item.fans),
    firstRecord(item.singer),
    firstRecord(item.artist),
  ].filter((record): record is RawRecord => Boolean(record));

  const userId = readSocialText(
    pickFromRecords(nested, [
      'userid',
      'user_id',
      'userId',
      'uid',
      'id',
      't_userid',
      'visit_userid',
      'friend_userid',
      'fan_userid',
      'singerid',
      'singer_id',
      'author_id',
    ]),
  );
  const singerId = readSocialText(pickFromRecords(nested, ['singerid', 'singer_id']));
  // 合并关注列表包含没有酷狗用户账号的歌手，仍是有效关注，不能丢弃。
  const isArtistOnly = userId === '0' && /^[1-9]\d*$/.test(singerId);
  if (tab === 'follow' && userId === '0' && !isArtistOnly) return null;
  const nickname =
    readSocialText(
      pickFromRecords(nested, [
        'nickname',
        'nick_name',
        'nick',
        'username',
        'user_name',
        'singername',
        'singer_name',
        'author_name',
        'name',
      ]),
    ) || `用户 ${userId || index + 1}`;
  const avatar = normalizeCoverUrl(
    readSocialText(
      pickFromRecords(nested, [
        'sizable_avatar',
        'avatar',
        'user_pic',
        'headimg',
        'head_img',
        'img',
        'pic',
        'sizable_cover',
        'cover',
      ]),
    ),
    160,
  );
  const description = readSocialText(
    pickFromRecords(nested, ['signature', 'descri', 'description', 'intro', 'mood', 'memo']),
  );
  const timeText = formatSocialTime(
    pickFromRecords(nested, [
      'visit_time',
      'visitor_time',
      'time',
      'ctime',
      'add_time',
      'update_time',
      'lasttime',
    ]),
  );
  const relationText = resolveSocialMeta(nested, tab, timeText);
  const isFriend = readSocialText(pickFromRecords(nested, ['is_friend', 'isFriend']));
  // 社交写接口只接受用户 ID，不能使用歌手 ID 或无身份信息的列表行 ID。
  const followUserId = readSocialText(
    pickFromRecords(nested, [
      'userid',
      'user_id',
      'userId',
      'uid',
      't_userid',
      'visit_userid',
      'friend_userid',
      'fan_userid',
    ]),
  );
  const canFollow =
    followUserId === userId &&
    /^[1-9]\d*$/.test(userId) &&
    String(userStore.info?.userid ?? '') !== userId;
  const friendAction = !canFollow
    ? ''
    : tab === 'follow' || tab === 'friends' || (tab === 'fans' && isFriend === '1')
      ? 'unfollow'
      : tab === 'fans' && isFriend === '0'
        ? 'follow'
        : '';
  const rawId = isArtistOnly ? `singer:${singerId}` : userId || `row-${tab}-${index}`;
  const identity = getUserIdentity(
    {
      ...Object.assign({}, ...nested.slice().reverse()),
      ...(isArtistOnly ? { singer_status: 1 } : {}),
    },
    true,
  );

  const mapped: SocialUser = {
    key: rawId,
    userId,
    canMessage: canFollow,
    nickname,
    avatar,
    identityIcon: identity.avatarIcon,
    identityLabel: identity.avatarLabel,
    badges: identity.badges,
    description: description || (isArtistOnly ? '歌手' : ''),
    meta: relationText,
    friendAction,
    raw: item,
  };
  socialUserScopes.set(mapped, captureProfileScope());
  return mapped;
};

const getSocialErrorMessage = (error: unknown, fallback: string) => {
  const response = (error as { response?: { body?: unknown } } | null)?.response;
  const body =
    response?.body && typeof response.body === 'object'
      ? (response.body as Record<string, unknown>)
      : undefined;
  const message = readSocialText(
    body?.msg,
    body?.error,
    body?.errmsg,
    error instanceof Error ? error.message : '',
  );
  return message && !message.startsWith('API Error:') ? message : fallback;
};

const resetListeningRankState = () => {
  listeningRankActive.value = false;
  listeningRankCategory.value = 0;
  listeningRankGrowthSummary.value = null;
  for (const bucket of listeningRankBuckets) {
    bucket.token++;
    bucket.entries = [];
    bucket.summary = null;
    bucket.loaded = false;
    bucket.loading = false;
    bucket.error = '';
    bucket.page = 1;
    bucket.requestedPage = 1;
    bucket.lastCount = 0;
    bucket.loadedAt = 0;
  }
};

const deactivateListeningRank = () => {
  listeningRankActive.value = false;
  for (const bucket of listeningRankBuckets) {
    bucket.token++;
    bucket.loading = false;
  }
};

const loadListeningRank = async (page: number) => {
  if (!listeningRankActive.value || disposed || !userStore.isLoggedIn || page < 1) return;
  const category = listeningRankCategory.value;
  const bucket = listeningRankBuckets[category];
  if (bucket.loading) return;
  const isCurrent = captureProfileScope();
  const token = ++bucket.token;
  bucket.requestedPage = page;
  bucket.error = '';
  bucket.loading = true;
  try {
    const response = await getConceptListeningRank({
      rankType: (category + 2) as 2 | 3 | 4,
      page,
      pageSize: LISTENING_RANK_PAGE_SIZE,
    });
    if (!isCurrent() || token !== bucket.token || !listeningRankActive.value) return;
    const body = isPlainRecord(response) ? response : {};
    const status = body.status === undefined ? 1 : Number(body.status);
    const errorCode = Number(body.error_code ?? body.errcode ?? 0);
    if (status === 0 || errorCode !== 0) {
      bucket.error = readSocialText(body.msg, body.error, body.errmsg) || '听歌榜单加载失败';
      return;
    }
    const pageData = normalizeListeningRankPage(response);
    bucket.entries = pageData.entries;
    bucket.summary = pageData.summary;
    bucket.loaded = true;
    bucket.page = page;
    bucket.lastCount = pageData.entries.length;
    bucket.loadedAt = Date.now();
    bucket.error = '';
    listeningRankGrowthSummary.value = pageData.summary;
  } catch (error) {
    if (!isCurrent() || token !== bucket.token || !listeningRankActive.value) return;
    bucket.error = getSocialErrorMessage(error, '听歌榜单加载失败');
  } finally {
    if (isCurrent() && token === bucket.token) bucket.loading = false;
  }
};

const activateListeningRank = () => {
  listeningRankActive.value = true;
  const bucket = listeningRankBuckets[listeningRankCategory.value];
  if (
    !bucket.loaded ||
    !bucket.loadedAt ||
    Date.now() - bucket.loadedAt >= LISTENING_RANK_CACHE_MS
  ) {
    void loadListeningRank(1);
  }
};

const selectListeningRankCategory = (index: number) => {
  if (index < 0 || index >= listeningRankBuckets.length || index === listeningRankCategory.value)
    return;
  const previous = listeningRankBuckets[listeningRankCategory.value];
  previous.token++;
  previous.loading = false;
  listeningRankCategory.value = index;
  if (listeningRankActive.value && !listeningRankBuckets[index].loaded) {
    void loadListeningRank(1);
  }
};

const currentListeningRankBucket = computed(
  () => listeningRankBuckets[listeningRankCategory.value],
);
const listeningRankEntries = computed(() => currentListeningRankBucket.value.entries);
const listeningRankLoading = computed(() => currentListeningRankBucket.value.loading);
const listeningRankError = computed(() => currentListeningRankBucket.value.error);
const listeningRankLoaded = computed(() => currentListeningRankBucket.value.loaded);
const listeningRankPage = computed(() => currentListeningRankBucket.value.page);
const listeningRankHasNextPage = computed(() =>
  listeningRankHasNext(
    currentListeningRankBucket.value.summary,
    currentListeningRankBucket.value.page,
    currentListeningRankBucket.value.lastCount,
  ),
);
const listeningRankLabelsList = computed(() =>
  listeningRankLabels(listeningRankGrowthSummary.value),
);
const listeningRankOwnRankText = computed(() =>
  listeningRankOwnRank(currentListeningRankBucket.value.summary),
);
const listeningRankOwnPointsText = computed(() =>
  listeningRankOwnPoints(currentListeningRankBucket.value.summary),
);
const listeningRankGrowthView = computed(() =>
  buildListeningRankGrowth(listeningRankGrowthSummary.value),
);
const refreshListeningRanks = () => {
  void loadListeningRank(1);
};
const retryListeningRank = () => {
  void loadListeningRank(currentListeningRankBucket.value.requestedPage);
};
const previousListeningRankPage = () => {
  const page = currentListeningRankBucket.value.page;
  if (page > 1) void loadListeningRank(page - 1);
};
const nextListeningRankPage = () => {
  if (!listeningRankHasNextPage.value) return;
  void loadListeningRank(currentListeningRankBucket.value.page + 1);
};

const applyConfirmedFollow = (users: SocialUser[], tab: SocialTabKey, change: ConfirmedFollow) => {
  const { user, following, mutual } = change;
  if (tab === 'fans') {
    for (const row of users) {
      if (row.userId === user.userId) row.friendAction = following ? 'unfollow' : 'follow';
    }
    return users;
  }
  const included = tab === 'follow' ? following : mutual;
  if (!included) return users.filter((row) => row.userId !== user.userId);
  if (users.some((row) => row.userId === user.userId)) return users;
  const row: SocialUser = {
    ...user,
    friendAction: 'unfollow',
    meta: tab === 'friends' ? '互相关注' : user.meta,
  };
  socialUserScopes.set(row, captureProfileScope());
  return [row, ...users];
};

const reconcileSocialUsers = (
  users: SocialUser[],
  tab: SocialTabKey,
  requestedChanges: Map<string, ConfirmedFollow>,
) => {
  for (const [userId, change] of confirmedFollows) {
    if (!change.tabs.has(tab)) continue;
    const row = users.find((user) => user.userId === userId);
    const matches =
      tab === 'fans'
        ? row?.friendAction === (change.following ? 'unfollow' : 'follow')
        : Boolean(row) === (tab === 'follow' ? change.following : change.mutual);
    // 操作前发出的请求不能确认新关系，即使返回值碰巧一致。
    if (requestedChanges.get(userId) === change && matches) {
      change.tabs.delete(tab);
      if (change.tabs.size === 0) confirmedFollows.delete(userId);
    } else {
      users = applyConfirmedFollow(users, tab, change);
    }
  }
  return users;
};

const loadSocialList = async (tab = activeSocialTab.value, force = false) => {
  if (!userStore.isLoggedIn || disposed) return false;
  const isCurrent = captureProfileScope();
  // 写操作后的刷新必须等旧请求结束，再取一次，避免拿到操作前的关系。
  while (socialListRequests[tab]) {
    const loaded = await socialListRequests[tab];
    if (!isCurrent()) return false;
    if (!force) return loaded;
  }
  if (socialLoaded[tab] && !force) return true;

  socialLoading[tab] = true;
  socialError[tab] = '';
  const requestedChanges = new Map(confirmedFollows);
  const pending = (async () => {
    try {
      const payload = await socialTabFetcher[tab]();
      if (!isCurrent()) return false;
      const records = findFirstArray(unwrapPayload(payload), socialListKeys[tab]);
      const users = records
        .map((item, index) => mapSocialUser(item, index, tab))
        .filter((item): item is SocialUser => Boolean(item));
      socialUsers[tab] = reconcileSocialUsers(users, tab, requestedChanges);
      socialLoaded[tab] = true;
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      logger.error('Profile', `Load ${tab} failed:`, error);
      socialError[tab] = getSocialErrorMessage(error, '列表加载失败，请稍后重试');
      return false;
    } finally {
      if (isCurrent()) socialLoading[tab] = false;
    }
  })();
  if (isCurrent()) socialListRequests[tab] = pending;
  try {
    return await pending;
  } finally {
    if (socialListRequests[tab] === pending) delete socialListRequests[tab];
  }
};

const toggleSocialFollow = async (item: SocialUser) => {
  if (
    !isCurrentSocialUser(item) ||
    !item.friendAction ||
    socialFollowPending.has(item.userId) ||
    !/^[1-9]\d*$/.test(item.userId) ||
    String(userStore.info?.userid ?? '') === item.userId
  )
    return;

  const isCurrent = captureProfileScope();
  const following = item.friendAction === 'follow';
  socialFollowPending.add(item.userId);
  try {
    let alreadyFollowed = false;
    let mutual = following;
    const wasFriend =
      confirmedFollows.get(item.userId)?.mutual ??
      (socialUsers.friends.some((row) => row.userId === item.userId) ||
        socialUsers.fans.some(
          (row) => row.userId === item.userId && row.friendAction === 'unfollow',
        ) ||
        item.meta === '互相关注');
    try {
      const payload = await (following ? addUserFollow : deleteUserFollow)({ tuid: item.userId });
      if (!isCurrent()) return;
      if (
        !isPlainRecord(payload) ||
        Number(payload.status) !== 1 ||
        Number(payload.error_code ?? 0) !== 0
      ) {
        throw Object.assign(new Error('关注操作失败'), { response: { body: payload } });
      }
      if (following && isPlainRecord(payload.data) && payload.data.is_friend !== undefined) {
        mutual = Number(payload.data.is_friend) === 1;
      }
    } catch (error) {
      if (!isCurrent()) return;
      const body = (error as { response?: { body?: RawRecord } })?.response?.body;
      if (!following || Number(body?.error_code) !== 31702) throw error;
      alreadyFollowed = true;
    }

    const change: ConfirmedFollow = {
      user: item,
      following,
      mutual,
      tabs: new Set(['follow', 'friends', 'fans']),
    };
    confirmedFollows.set(item.userId, change);
    if (!socialLoaded.follow && !alreadyFollowed) {
      followCountAdjustment.value += following ? 1 : -1;
    }
    if (!socialLoaded.friends) {
      if (following && mutual && !alreadyFollowed) friendCountAdjustment.value++;
      else if (!following && wasFriend) friendCountAdjustment.value--;
    }
    for (const tab of change.tabs) {
      socialUsers[tab] = applyConfirmedFollow(socialUsers[tab], tab, change);
    }
    item.friendAction = following ? 'unfollow' : 'follow';
    // pending 覆盖「写入 + 随后的列表刷新」整段流程：刷新期间提前释放会让用户
    // 再次点击时发起第二次相反写入，最终状态取决于响应顺序。
    if (alreadyFollowed) toastStore.info('已关注该用户');
    else toastStore.success(following ? '关注成功' : '已取消关注');
    const refreshed = await Promise.all(
      (['follow', 'friends', 'fans'] as const).map((tab) =>
        isCurrent() ? loadSocialList(tab, true) : Promise.resolve(false),
      ),
    );
    if (isCurrent() && refreshed.some((loaded) => !loaded)) {
      toastStore.warning('关系已更新，部分列表刷新失败，请重试');
    }
  } catch (error) {
    if (!isCurrent()) return;
    logger.error('Profile', 'Update follow failed:', error);
    toastStore.warning(
      getSocialErrorMessage(error, following ? '关注失败，请稍后重试' : '取消关注失败，请稍后重试'),
    );
  } finally {
    if (isCurrent()) socialFollowPending.delete(item.userId);
  }
};

const openSocialDrawer = (tab: SocialTabKey) => {
  activeSocialTab.value = tab;
  resetChat();
  socialDrawerOpen.value = true;
  void loadSocialList(tab);
};

const selectSocialTab = (tab: SocialTabKey) => {
  activeSocialTab.value = tab;
  resetChat();
  void loadSocialList(tab);
};

const refreshSocialList = () => {
  void loadSocialList(activeSocialTab.value, true);
};

const getMessageRecords = (payload: unknown) =>
  findFirstArray(unwrapPayload(payload), ['messages', 'msgs', 'list', 'lists', 'items', 'data']);

const resolveMessageBody = (record: RawRecord) => {
  const message = firstRecord(record.message, record.msg, record.content);
  const source = message ?? record;
  const type = readSocialNumber(source.msgtype, source.type, record.msgtype, record.type);
  const text = readSocialText(
    source.alert,
    source.text,
    source.content,
    source.msg,
    record.alert,
    record.text,
  );
  const imageUrl = normalizeCoverUrl(
    readSocialText(source.url, source.pic, source.img, source.image, record.url),
    320,
  );
  return { source, type, text, imageUrl };
};

const readChatMessageId = (record: RawRecord, source: RawRecord) =>
  readSocialText(record.msgid, record.msg_id, record.id, source.msgid, source.msg_id, source.id);

const readChatPartyId = (record: RawRecord, source: RawRecord, keys: string[]) =>
  readSocialText(...keys.flatMap((key) => [record[key], source[key]]));

const readChatDirection = (record: RawRecord, source: RawRecord) =>
  readSocialText(
    record.is_self,
    record.isSelf,
    record.is_me,
    record.isMe,
    record.self,
    record.mine,
    record.is_send,
    record.isSend,
    record.from_me,
    record.fromMe,
    record.direction,
    record.flow,
    source.is_self,
    source.isSelf,
    source.is_me,
    source.isMe,
    source.self,
    source.mine,
    source.is_send,
    source.isSend,
    source.from_me,
    source.fromMe,
    source.direction,
    source.flow,
  ).toLowerCase();

const isSelfDirection = (value: string) =>
  ['1', 'true', 'self', 'me', 'mine', 'send', 'sent', 'out', 'outgoing', 'right'].includes(value);

const mapChatMessage = (item: unknown, index: number): ChatMessage | null => {
  if (!isPlainRecord(item)) return null;
  const currentUserId = String(userStore.info?.userid ?? '');
  const { source, type, text, imageUrl } = resolveMessageBody(item);
  const messageId = readChatMessageId(item, source);
  const senderId = readChatPartyId(item, source, [
    'fromuid',
    'from_uid',
    'from_userid',
    'from_user_id',
    'senderid',
    'sender_id',
    'send_uid',
    'send_userid',
    'uid',
    'userid',
    'user_id',
  ]);
  const receiverId = readChatPartyId(item, source, [
    'touid',
    'to_uid',
    'to_userid',
    'to_user_id',
    'receiverid',
    'receiver_id',
    'targetid',
    'target_id',
    'tuid',
  ]);
  const targetUserId = socialChatTarget.value?.userId || '';
  const direction = readChatDirection(item, source);
  const isSelf =
    Boolean(messageId && sentChatMessageIds.has(messageId)) ||
    isSelfDirection(direction) ||
    Boolean(currentUserId && senderId && senderId === currentUserId) ||
    Boolean(receiverId && targetUserId && receiverId === targetUserId);

  return {
    id: messageId || `message-${index}`,
    text: text || (type === 202 ? '[图片]' : type === 205 ? '[表情]' : '[消息]'),
    imageUrl,
    time: formatSocialTime(
      item.time ?? item.timestamp ?? item.ctime ?? item.addtime ?? source.time ?? source.ctime,
    ),
    isSelf,
    nickname: isSelf
      ? userInfo.value?.nickname || '我'
      : socialChatTarget.value?.nickname || '对方',
    avatar: isSelf ? userInfo.value?.pic || '' : socialChatTarget.value?.avatar || '',
    type,
    raw: item,
  };
};

const loadChatMessages = async (
  target = socialChatTarget.value,
  options: { silent?: boolean } = {},
) => {
  if (
    !target?.userId ||
    !isCurrentSocialUser(target) ||
    target.userId !== socialChatTarget.value?.userId
  )
    return;
  const isCurrentChat = captureChatScope(target);
  const sequence = ++chatRequestSequence;
  const isCurrent = () => isCurrentChat() && sequence === chatRequestSequence;
  socialChatLoading.value = !options.silent;
  try {
    const payload = await getUserFollowMessages({ id: target.userId, pagesize: 30 });
    if (!isCurrent()) return;
    const records = getMessageRecords(payload);
    const firstRecordWithTag = records.find(
      (record): record is RawRecord => isPlainRecord(record) && Boolean(readSocialText(record.tag)),
    );
    const tag = readSocialText(
      isPlainRecord(payload) ? payload.tag : '',
      isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data.tag : '',
      firstRecordWithTag?.tag,
    );
    if (tag) socialChatTag.value = tag;
    socialChatMessages.value = records
      .map(mapChatMessage)
      .filter((item): item is ChatMessage => Boolean(item))
      .reverse();
  } catch (error) {
    if (!isCurrent()) return;
    logger.error('Profile', 'Load chat messages failed:', error);
    toastStore.warning(getSocialErrorMessage(error, '私信记录加载失败'));
  } finally {
    if (isCurrent()) socialChatLoading.value = false;
  }
};

const openSocialChat = (target: SocialUser) => {
  if (!target.canMessage || !isCurrentSocialUser(target)) return;
  resetChat();
  socialChatTarget.value = target;
  void loadChatMessages(target);
};

const closeSocialChat = () => resetChat();

const rememberSocialChatTag = (payload: unknown) => {
  const responseRecord = isPlainRecord(payload) ? payload : {};
  const dataRecord = firstRecord(responseRecord.data) ?? {};
  const tag = readSocialText(
    responseRecord.tag,
    responseRecord.chat_tag,
    responseRecord.chatTag,
    dataRecord.tag,
    dataRecord.chat_tag,
    dataRecord.chatTag,
  );
  if (tag) socialChatTag.value = tag;
};

const readSentChatMessageId = (payload: unknown) => {
  const responseRecord = isPlainRecord(payload) ? payload : {};
  const dataRecord = firstRecord(responseRecord.data) ?? {};
  return readSocialText(
    responseRecord.msgid,
    responseRecord.msg_id,
    responseRecord.id,
    dataRecord.msgid,
    dataRecord.msg_id,
    dataRecord.id,
  );
};

const rememberSentChatMessage = (messageId = '') => {
  if (messageId) sentChatMessageIds.add(messageId);
};

const sendSocialChat = async () => {
  const target = socialChatTarget.value;
  const draft = socialChatDraft.value;
  const text = draft.trim();
  if (!target?.userId || !isCurrentSocialUser(target) || !text || socialChatSending.value) return;
  const isCurrent = captureChatScope(target);
  if (text.length > SOCIAL_CHAT_TEXT_LIMIT) {
    toastStore.warning(`私信最多 ${SOCIAL_CHAT_TEXT_LIMIT} 字`);
    return;
  }

  socialChatSending.value = true;
  try {
    const chatTarget = socialChatTag.value ? { tag: socialChatTag.value } : { tuid: target.userId };
    const payload = await sendUserFollowChat({
      ...chatTarget,
      alert: text,
      nickname: userInfo.value?.nickname,
    });
    if (!isCurrent()) return;
    chatRequestSequence++;
    socialChatLoading.value = false;
    rememberSocialChatTag(payload);
    const messageId = readSentChatMessageId(payload);
    rememberSentChatMessage(messageId);
    socialChatMessages.value = [
      ...socialChatMessages.value.filter((message) => message.id !== messageId),
      {
        id: messageId || `local-${Date.now()}`,
        text,
        imageUrl: '',
        time: formatSocialTime(Date.now()),
        isSelf: true,
        nickname: userInfo.value?.nickname || '我',
        avatar: userInfo.value?.pic || '',
        type: 201,
        raw: {},
      },
    ];
    if (socialChatDraft.value === draft) socialChatDraft.value = '';
    toastStore.success('私信已发送');
    cancelChatRefresh();
    const timer = window.setTimeout(() => {
      if (chatRefreshTimer === timer) chatRefreshTimer = null;
      if (isCurrent()) void loadChatMessages(target, { silent: true });
    }, 350);
    chatRefreshTimer = timer;
  } catch (error) {
    if (!isCurrent()) return;
    logger.error('Profile', 'Send chat failed:', error);
    toastStore.warning(getSocialErrorMessage(error, '私信发送失败'));
  } finally {
    if (isCurrent()) socialChatSending.value = false;
  }
};

const loadData = async () => {
  if (!userStore.isLoggedIn || disposed) return;
  const isCurrentProfile = captureProfileScope();
  const sequence = ++profileLoadSequence;
  const isCurrent = () => isCurrentProfile() && sequence === profileLoadSequence;
  isLoading.value = true;
  try {
    await userStore.fetchUserInfo();
    if (!isCurrent()) return;
    // 并行刷新听歌等级信息（等级/积分），不阻塞主流程
    profileGradeLoading.value = true;
    void userStore.fetchGradeInfo().finally(() => {
      if (isCurrent()) profileGradeLoading.value = false;
    });
    void loadProfileBusinessProducts();
    if (!isCurrent()) return;
    void loginDeviceStore.fetchDevices();
    if (!isCurrent()) return;
    void loadSocialList('follow');
  } catch (e) {
    if (isCurrent()) logger.error('Profile', 'Load Data Error:', e);
  } finally {
    if (isCurrent()) isLoading.value = false;
  }
};

const handleLogout = () => {
  showLogoutConfirm.value = true;
};

const confirmLogout = (keepAccount: boolean) => {
  showLogoutConfirm.value = false;
  loginDeviceStore.reset();
  userStore.logout({ keepAccount });
  router.push('/main');
};

const openDeviceManager = async () => {
  showDeviceManager.value = true;
  if (!loginDeviceStore.loaded && !loginDeviceStore.loading) {
    await loginDeviceStore.fetchDevices();
  }
};

const refreshLoginDevices = async () => {
  await loginDeviceStore.fetchDevices();
};

const requestKickDevice = (device: LoginDeviceSession) => {
  if (!device.canKick) return;
  pendingKickDevice.value = device;
  showKickConfirm.value = true;
};

const confirmKickDevice = async () => {
  const device = pendingKickDevice.value;
  if (!device) return;
  const isCurrent = captureProfileScope();
  const ok = await loginDeviceStore.kickDevice(device);
  if (ok && isCurrent() && pendingKickDevice.value === device) {
    showKickConfirm.value = false;
    pendingKickDevice.value = null;
  }
};

const showLogoutConfirm = ref(false);

watchUserSession(userStore, resetProfileState, { flush: 'sync' });
watchUserSession(userStore, () => void loadData());
watch(
  showGradeDetail,
  (open) => {
    if (!open) deactivateListeningRank();
  },
  { flush: 'sync' },
);
watch(
  socialDrawerOpen,
  (open) => {
    if (!open) resetChat();
  },
  { flush: 'sync' },
);
onMounted(() => loadData());
onUnmounted(() => {
  disposed = true;
  resetProfileState();
});
</script>

<template>
  <PageScrollContainer class="profile-page-container">
    <div class="profile-page select-none bg-bg-main">
      <template v-if="userStore.isLoggedIn && userInfo">
        <div class="profile-content">
          <div class="w-full">
            <!-- 1. Header -->
            <header class="profile-page-header">
              <h1 class="text-[20px] font-semibold tracking-tight">个人中心</h1>
              <div class="flex flex-wrap items-center justify-end gap-2">
                <Button
                  variant="unstyled"
                  size="icon"
                  @click="showAccountSwitcher = true"
                  class="action-icon flex items-center justify-center border border-[var(--control-border)] text-[var(--icon-main)] hover:bg-[var(--control-hover-bg)] hover:text-text-main transition-all active:scale-90"
                  tooltip="切换账号"
                  aria-label="切换账号"
                >
                  <Icon :icon="iconUsers" width="20" height="20" />
                </Button>
                <Button
                  variant="unstyled"
                  size="icon"
                  @click="openProfileEditor"
                  class="action-icon flex items-center justify-center border border-[var(--control-border)] text-[var(--icon-main)] hover:bg-[var(--control-hover-bg)] hover:text-text-main transition-all active:scale-90"
                  tooltip="编辑个人资料"
                  aria-label="编辑个人资料"
                >
                  <Icon :icon="iconPencil" width="19" height="19" />
                </Button>
                <Button
                  variant="unstyled"
                  size="icon"
                  @click="showListeningPreferences = true"
                  class="action-icon flex items-center justify-center border border-[var(--control-border)] text-[var(--icon-main)] hover:bg-[var(--control-hover-bg)] hover:text-text-main transition-all active:scale-90"
                  tooltip="听歌偏好"
                  aria-label="听歌偏好"
                >
                  <Icon :icon="iconHeadphones" width="20" height="20" />
                </Button>
                <Button
                  variant="unstyled"
                  size="icon"
                  @click="openDeviceManager"
                  class="action-icon flex items-center justify-center border border-[var(--control-border)] text-[var(--icon-main)] hover:bg-[var(--control-hover-bg)] hover:text-text-main transition-all active:scale-90"
                  tooltip="登录设备"
                  aria-label="登录设备"
                >
                  <Icon :icon="iconSmartphone" width="20" height="20" />
                </Button>
                <Button
                  variant="unstyled"
                  size="icon"
                  @click="handleLogout"
                  class="action-icon flex items-center justify-center border border-[var(--control-border)] hover:bg-red-500/10 hover:text-red-500 transition-all active:scale-90"
                  tooltip="退出登录"
                  aria-label="退出登录"
                >
                  <Icon :icon="iconLogOut" width="20" height="20" />
                </Button>
              </div>
            </header>

            <section class="profile-overview" aria-label="个人资料">
              <div class="profile-overview-grid">
                <div class="profile-identity-area">
                  <div class="profile-identity">
                    <button
                      v-tooltip="'修改头像'"
                      type="button"
                      class="profile-avatar-button group relative rounded-full shrink-0"
                      :disabled="isUploadingAvatar"
                      aria-label="修改头像"
                      @click="triggerAvatarPicker"
                    >
                      <UserAvatar
                        :src="userInfo.pic"
                        :size="56"
                        :identity-inset="3"
                        :identity-icon="userIdentity.avatarIcon"
                        :identity-label="userIdentity.avatarLabel"
                      />
                      <span
                        class="absolute inset-0 rounded-full flex items-center justify-center bg-black/45 text-white opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity"
                      >
                        <span
                          v-if="isUploadingAvatar"
                          class="w-5 h-5 rounded-full border-2 border-white border-t-transparent animate-spin"
                        ></span>
                        <Icon v-else :icon="iconPencil" width="20" height="20" />
                      </span>
                    </button>

                    <input
                      ref="avatarInput"
                      type="file"
                      accept="image/jpeg,image/png,image/gif"
                      hidden
                      @change="handleAvatarSelected"
                    />
                    <div class="profile-identity-copy">
                      <div class="profile-name-line">
                        <h2>{{ userInfo.nickname }}</h2>

                        <span
                          v-if="primaryVipBadge"
                          class="profile-member-badge"
                          :class="`is-${primaryVipBadge.kind}`"
                          >{{ primaryVipBadge.label }}</span
                        >
                        <Tag v-if="ipLocation" tone="muted" aria-label="地域">{{ ipLocation }}</Tag>
                      </div>
                      <p v-if="detail.descri" class="profile-signature">{{ detail.descri }}</p>
                    </div>
                  </div>
                  <UserIdentitySummary :identity="userIdentity" class="profile-identity-labels" />
                  <div class="profile-stats">
                    <button
                      type="button"
                      class="profile-stat profile-social-stat"
                      aria-label="查看好友列表"
                      @click="openSocialDrawer('friends')"
                    >
                      <span class="profile-stat-value"><RollingNumber :value="friendCount" /></span
                      ><span class="profile-stat-label">好友</span>
                    </button>
                    <button
                      type="button"
                      class="profile-stat profile-social-stat"
                      aria-label="查看关注列表"
                      @click="openSocialDrawer('follow')"
                    >
                      <span class="profile-stat-value"><RollingNumber :value="followCount" /></span
                      ><span class="profile-stat-label">关注</span>
                    </button>
                    <button
                      type="button"
                      class="profile-stat profile-social-stat"
                      aria-label="查看粉丝列表"
                      @click="openSocialDrawer('fans')"
                    >
                      <span class="profile-stat-value"
                        ><RollingNumber :value="String(detail.fans || 0)" /></span
                      ><span class="profile-stat-label">粉丝</span>
                    </button>
                    <button
                      type="button"
                      class="profile-stat profile-social-stat"
                      aria-label="查看访客列表"
                      @click="openSocialDrawer('visitors')"
                    >
                      <span class="profile-stat-value"><RollingNumber :value="visitorCount" /></span
                      ><span class="profile-stat-label">访客</span>
                    </button>
                  </div>
                </div>
                <section class="profile-growth-card" aria-label="听歌成长">
                  <div class="profile-growth-head">
                    <span class="profile-growth-title">听歌成长</span>
                    <span class="profile-growth-kind">主站</span>
                    <span class="profile-growth-spacer"></span>
                    <button
                      type="button"
                      class="profile-growth-details app-focus-ring-soft"
                      @click="openGradeDetail"
                    >
                      等级详情
                      <Icon :icon="iconChevronRight" width="12" height="12" />
                    </button>
                  </div>
                  <div class="profile-growth-level-row">
                    <span class="profile-growth-level">{{
                      profileGrowth.gradeKnown ? `Lv.${profileGrowth.grade}` : '—'
                    }}</span>
                    <span v-if="profileGrowth.available" class="profile-growth-points"
                      >{{ profileGrowth.current?.toLocaleString() }} /
                      {{ profileGrowth.target?.toLocaleString() }}</span
                    >
                  </div>
                  <div
                    class="profile-growth-track"
                    role="progressbar"
                    aria-label="听歌等级进度"
                    :aria-valuenow="Math.round(profileGrowth.progress * 100)"
                    aria-valuemin="0"
                    aria-valuemax="100"
                  >
                    <div
                      class="profile-growth-fill"
                      :style="{ width: `${profileGrowth.progress * 100}%` }"
                    ></div>
                  </div>
                  <p class="profile-growth-remaining">
                    {{
                      profileGrowth.available
                        ? `距 Lv.${profileGrowth.nextGrade} 还差 ${profileGrowth.remaining?.toLocaleString()} 听歌值`
                        : gradeLoading || profileGradeLoading || isLoading
                          ? '正在获取升级进度…'
                          : '暂未获取到升级进度'
                    }}
                  </p>
                  <dl class="profile-growth-times">
                    <div>
                      <dd>{{ listeningDuration || '—' }}</dd>
                      <dt>累计听歌</dt>
                    </div>
                    <div>
                      <dd>{{ accountAge }}</dd>
                      <dt>乐龄</dt>
                    </div>
                  </dl>
                </section>
              </div>
            </section>

            <section class="profile-memberships-section" aria-label="会员权益">
              <div class="profile-memberships-head">
                <h3>会员权益</h3>
                <button
                  type="button"
                  class="profile-membership-growth-tag app-focus-ring-soft"
                  @click="showMembershipGrowth = true"
                >
                  {{ membershipGrowthLabel }}
                  <Icon :icon="iconChevronRight" width="12" height="12" />
                </button>
              </div>
              <div class="profile-membership-grid">
                <article
                  v-for="card in profileMembershipCards"
                  :key="card.kind"
                  class="profile-membership-card"
                  :class="{ 'is-active': card.active }"
                >
                  <div class="profile-membership-head">
                    <span class="profile-membership-icon" :class="`is-${card.kind}`">
                      <Icon :icon="iconDiamond" width="18" height="18" />
                    </span>
                    <h4>{{ card.label }}</h4>
                    <Tag
                      v-if="card.active && card.annual"
                      color="#e8a317"
                      class="profile-membership-annual"
                      >{{ card.annualLabel }}</Tag
                    >
                  </div>
                  <div v-if="card.active" class="profile-expiry">
                    <span>{{ card.expires }}</span>
                    <Popover
                      trigger="hover"
                      side="top"
                      align="center"
                      :side-offset="6"
                      contentClass="vip-expire-popover"
                    >
                      <template #trigger
                        ><button
                          type="button"
                          class="profile-expiry-info app-focus-ring-soft"
                          :aria-label="`查看${card.label}到期时间`"
                        >
                          <Icon :icon="iconInfo" width="13" height="13" /></button
                      ></template>
                      <dl class="profile-expiry-details">
                        <div>
                          <dt>开始时间</dt>
                          <dd>{{ card.beginsAt }}</dd>
                        </div>
                        <div>
                          <dt>到期时间</dt>
                          <dd>{{ card.expiresAt }}</dd>
                        </div>
                      </dl>
                    </Popover>
                  </div>
                  <p v-else class="profile-expiry profile-membership-inactive">未开通</p>
                  <p v-if="card.active && card.paidLabel" class="profile-membership-paid">
                    {{ card.paidLabel }}
                  </p>
                </article>
              </div>
            </section>

            <section class="profile-details" aria-label="账号概况">
              <div class="profile-account-summary" role="group" aria-label="账号档案">
                <dl class="profile-account-basics">
                  <div>
                    <dt>用户 ID</dt>
                    <dd>{{ userInfo.userid }}</dd>
                  </div>
                  <div>
                    <dt>性别</dt>
                    <dd>{{ gender }}</dd>
                  </div>
                  <div class="profile-account-location">
                    <dt>所在地区</dt>
                    <dd>{{ location }}</dd>
                  </div>
                </dl>
                <dl
                  v-if="userIdentity.studentSchool || userIdentity.studentExpireTime"
                  class="profile-account-student"
                >
                  <div v-if="userIdentity.studentSchool">
                    <dt>学生学校</dt>
                    <dd>{{ userIdentity.studentSchool }}</dd>
                  </div>
                  <div v-if="userIdentity.studentExpireTime">
                    <dt>学生认证到期</dt>
                    <dd>{{ userIdentity.studentExpireTime }}</dd>
                  </div>
                </dl>
              </div>
            </section>
          </div>
        </div>
      </template>

      <div
        v-else
        class="h-full flex flex-col items-center justify-center text-text-secondary italic"
      >
        <Icon :icon="iconUser" width="64" height="64" class="mb-4" />
        <span class="text-[16px] font-bold">请先登录以查看个人中心</span>
        <Button
          variant="primary"
          size="default"
          @click="router.push('/login')"
          class="mt-6 rounded-full not-italic"
          >立即登录</Button
        >
      </div>
    </div>

    <LogoutConfirmDialog v-model:open="showLogoutConfirm" @confirm="confirmLogout" />
    <AccountSwitcherDialog v-model:open="showAccountSwitcher" />

    <Dialog
      v-model:open="showProfileEditor"
      title="编辑个人资料"
      description="修改后的资料会同步到当前酷狗账号。"
      contentClass="profile-editor-dialog"
      :showClose="true"
      :closeOnEscape="!isSavingProfile"
      :closeOnInteractOutside="!isSavingProfile"
    >
      <div class="profile-editor-form">
        <label class="profile-editor-field">
          <span>昵称</span>
          <Input v-model="profileForm.nickname" placeholder="请输入昵称" />
        </label>

        <div class="profile-editor-row">
          <label class="profile-editor-field">
            <span>性别</span>
            <div class="profile-editor-select">
              <Select
                v-model="profileForm.sex"
                class="profile-editor-select-trigger"
                :options="genderOptions"
                placeholder="请选择性别"
                aria-label="性别"
              />
            </div>
          </label>
          <label class="profile-editor-field">
            <span>生日</span>
            <DatePicker
              v-model="profileForm.birthday"
              min="1900-01-01"
              :max="birthdayMax"
              placeholder="请选择生日"
              aria-label="生日"
              clearable
            />
          </label>
        </div>

        <div class="profile-editor-row">
          <label class="profile-editor-field">
            <span>省份</span>
            <Input v-model="profileForm.province" placeholder="例如：广东" />
          </label>
          <label class="profile-editor-field">
            <span>城市</span>
            <Input v-model="profileForm.city" placeholder="例如：广州" />
          </label>
        </div>

        <label class="profile-editor-field">
          <span>个性签名</span>
          <Textarea
            v-model="profileForm.signature"
            :rows="3"
            :maxlength="PROFILE_SIGNATURE_LIMIT"
            :aria-invalid="profileSignatureOverLimit"
            placeholder="写下一句想说的话"
            textareaClass="profile-editor-signature"
          />
          <small class="flex items-center justify-between gap-3">
            <span>留空保存可清除个性签名</span>
            <span
              class="shrink-0 tabular-nums"
              :class="{ 'text-[var(--state-danger)]': profileSignatureOverLimit }"
              >{{ profileForm.signature.length }} / {{ PROFILE_SIGNATURE_LIMIT }}</span
            >
          </small>
        </label>
      </div>
      <template #footer>
        <Button
          variant="primary"
          size="default"
          :loading="isSavingProfile"
          :disabled="profileSignatureOverLimit"
          @click="saveProfile"
          >保存修改</Button
        >
        <Button
          variant="outline"
          size="default"
          :disabled="isSavingProfile"
          @click="showProfileEditor = false"
          >取消</Button
        >
      </template>
    </Dialog>

    <ContentBlacklistDialog v-model:open="showContentBlacklist" />
    <ListeningPreferencesDialog
      v-model:open="showListeningPreferences"
      @blacklist="showContentBlacklist = true"
    />

    <Drawer
      v-model:open="socialDrawerOpen"
      :title="socialChatTarget?.nickname || activeSocialTabMeta.label"
      overlayClass="profile-social-drawer-overlay"
      panelClass="profile-social-drawer"
    >
      <div class="profile-social-shell">
        <DrawerHeader class="profile-social-header" @close="socialDrawerOpen = false">
          <template v-if="socialChatTarget" #leading
            ><Button
              variant="unstyled"
              size="icon"
              class="action-icon profile-social-icon-btn"
              tooltip="返回列表"
              aria-label="返回列表"
              @click="closeSocialChat"
              ><Icon :icon="iconChevronLeft" width="18" height="18" /></Button
          ></template>
          <template #title
            ><div class="profile-social-title">
              <h2>{{ socialChatTarget?.nickname || activeSocialTabMeta.label }}</h2>
            </div></template
          >
          <template #description
            ><span class="profile-social-kicker">{{
              socialChatTarget ? '私信会话' : '个人互动'
            }}</span></template
          >
          <template v-if="!socialChatTarget" #actions
            ><Button
              variant="unstyled"
              size="icon"
              class="action-icon profile-social-icon-btn"
              tooltip="刷新列表"
              aria-label="刷新列表"
              :disabled="isSocialBusy"
              @click="refreshSocialList"
              ><Icon
                :icon="iconRefreshCw"
                width="16"
                height="16"
                :class="isSocialBusy ? 'animate-spin' : ''" /></Button
          ></template>
        </DrawerHeader>

        <template v-if="!socialChatTarget">
          <CustomTabBar
            v-model="activeSocialTabIndex"
            class="profile-social-tabs"
            :tabs="socialTabLabels"
            aria-label="个人互动分类"
          />

          <div class="profile-social-list" :aria-busy="isSocialBusy">
            <div v-if="isSocialBusy && activeSocialUsers.length === 0" class="profile-social-state">
              正在加载{{ activeSocialTabMeta.label }}
            </div>
            <div
              v-else-if="socialError[activeSocialTab] && activeSocialUsers.length === 0"
              class="profile-social-state"
            >
              <p>{{ socialError[activeSocialTab] }}</p>
              <Button variant="outline" size="default" @click="refreshSocialList">重试</Button>
            </div>
            <div v-else-if="activeSocialUsers.length === 0" class="profile-social-state">
              {{ activeSocialTabMeta.empty }}
            </div>
            <div v-else class="profile-social-users">
              <div v-for="item in activeSocialUsers" :key="item.key" class="profile-social-user">
                <UserAvatar
                  :src="item.avatar"
                  :size="42"
                  class="profile-social-avatar"
                  :identity-icon="item.identityIcon"
                  :identity-label="item.identityLabel"
                />
                <div class="profile-social-user-main">
                  <div class="profile-social-user-line">
                    <strong>{{ item.nickname }}</strong>
                  </div>
                  <UserIdentityBadges :badges="item.badges" class="profile-social-labels" />
                  <p v-if="item.description !== '歌手'">
                    {{ item.description || `ID ${item.userId || '-'}` }}
                  </p>
                </div>
                <span v-if="item.meta && item.meta !== '歌手'" class="profile-social-meta">{{
                  item.meta
                }}</span>
                <div class="profile-social-user-actions">
                  <Button
                    v-if="item.friendAction"
                    type="button"
                    :variant="item.friendAction === 'follow' ? 'primary' : 'secondary'"
                    size="default"
                    class="profile-social-follow-btn"
                    :class="{ 'is-unfollow': item.friendAction === 'unfollow' }"
                    :loading="socialFollowPending.has(item.userId)"
                    :disabled="isSocialBusy"
                    @click.stop.prevent="toggleSocialFollow(item)"
                  >
                    <Icon
                      v-if="!socialFollowPending.has(item.userId)"
                      :icon="item.friendAction === 'follow' ? iconPlus : iconMinus"
                      class="profile-social-follow-icon"
                      width="14"
                      height="14"
                    />
                    <span>{{ item.friendAction === 'follow' ? '关注' : '取消关注' }}</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="default"
                    class="profile-social-message-btn"
                    :disabled="!item.canMessage"
                    @click="openSocialChat(item)"
                  >
                    <Icon :icon="iconMessageCircle" width="14" height="14" />
                    <span>私信</span>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <section class="profile-chat-panel">
            <div v-if="socialChatLoading" class="profile-social-state">正在获取私信记录</div>
            <div v-else-if="socialChatMessages.length === 0" class="profile-social-state">
              暂无私信记录
            </div>
            <div v-else class="profile-chat-list">
              <div
                v-for="message in socialChatMessages"
                :key="message.id"
                class="profile-chat-message"
                :class="{ 'is-self': message.isSelf }"
              >
                <Avatar :src="message.avatar" class="profile-chat-avatar" />
                <div class="profile-chat-bubble-wrap">
                  <div class="profile-chat-meta">
                    <strong>{{ message.nickname }}</strong>
                    <time v-if="message.time">{{ message.time }}</time>
                  </div>
                  <div class="profile-chat-bubble">
                    <img
                      v-if="message.imageUrl && message.type === 202"
                      :src="message.imageUrl"
                      alt=""
                    />
                    <span v-else>{{ message.text }}</span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <form class="profile-chat-composer" @submit.prevent="sendSocialChat">
            <textarea
              v-model="socialChatDraft"
              class="profile-chat-textarea"
              rows="1"
              :disabled="socialChatSending"
              :maxlength="SOCIAL_CHAT_TEXT_LIMIT"
              :aria-invalid="socialChatDraftOverLimit"
              placeholder="发送一条私信"
              aria-label="发送私信"
              @keydown.enter.exact.prevent="sendSocialChat"
            />
            <span class="profile-chat-count" :class="{ 'is-over-limit': socialChatDraftOverLimit }">
              {{ socialChatDraftLength }} / {{ SOCIAL_CHAT_TEXT_LIMIT }}
            </span>
            <Button
              type="submit"
              variant="primary"
              size="default"
              class="profile-chat-send"
              :loading="socialChatSending"
              :disabled="socialChatDraftOverLimit || !socialChatDraft.trim() || socialChatSending"
              aria-label="发送私信"
            >
              {{ socialChatSending ? '发送中…' : '发送' }}
            </Button>
          </form>
        </template>
      </div>
    </Drawer>

    <Dialog
      v-model:open="showGradeDetail"
      title="听歌等级"
      show-close
      no-scroll
      content-class="profile-grade-dialog"
    >
      <div class="profile-rank-panel" :aria-busy="listeningRankLoading">
        <div class="profile-rank-growth-card">
          <div class="profile-rank-growth-head">
            <span class="profile-rank-growth-title">概念版听歌等级</span>
            <Tag v-if="listeningRankGrowthView.speed" tone="accent" class="profile-rank-speed-tag"
              >{{ listeningRankGrowthView.speed }}
              {{ listeningRankGrowthView.boosted ? '加速中' : '听歌值' }}</Tag
            >
          </div>
          <div class="profile-rank-growth-score-row">
            <span class="profile-rank-growth-level">{{ listeningRankGrowthView.level }}</span>
            <span class="profile-rank-growth-points">{{ listeningRankGrowthView.points }}</span>
          </div>
          <div
            class="profile-rank-growth-track"
            role="progressbar"
            aria-label="概念版听歌等级进度"
            :aria-valuenow="Math.round(listeningRankGrowthView.progress * 100)"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <div
              class="profile-rank-growth-fill"
              :style="{ width: `${listeningRankGrowthView.progress * 100}%` }"
            ></div>
          </div>
          <p class="profile-rank-growth-remaining">
            {{
              listeningRankGrowthView.remaining ||
              (listeningRankLoading ? '正在获取升级进度…' : '暂未提供升级进度')
            }}
          </p>
          <dl class="profile-rank-growth-facts">
            <div>
              <dd>累计听歌 {{ listeningRankGrowthView.duration || '—' }}</dd>
            </div>
            <div>
              <dd>乐龄 {{ listeningRankGrowthView.age || '—' }}</dd>
            </div>
          </dl>
        </div>
        <CustomTabBar
          class="profile-rank-tabs"
          :tabs="listeningRankLabelsList"
          :model-value="listeningRankCategory"
          aria-label="听歌排行榜"
          @update:model-value="selectListeningRankCategory"
        />
        <div class="profile-rank-own-card">
          <div class="profile-rank-own-item">
            <span>我的排名</span>
            <strong>{{ listeningRankOwnRankText }}</strong>
          </div>
          <div class="profile-rank-own-item is-right">
            <span>本期听歌值</span>
            <strong>{{ listeningRankOwnPointsText }}</strong>
          </div>
        </div>
        <div v-if="listeningRankError" class="profile-rank-error">
          <p>{{ listeningRankError }}</p>
          <Button variant="outline" size="default" @click="retryListeningRank">重试</Button>
        </div>
        <div class="profile-rank-list" role="list">
          <div
            v-if="listeningRankLoading && listeningRankEntries.length === 0"
            class="profile-rank-state"
          >
            <span class="profile-rank-spinner" aria-hidden="true"></span>
            <span>正在加载榜单…</span>
          </div>
          <div
            v-else-if="
              listeningRankLoaded && !listeningRankError && listeningRankEntries.length === 0
            "
            class="profile-rank-state"
          >
            本期暂无榜单数据
          </div>
          <div
            v-for="(entry, index) in listeningRankEntries"
            :key="`${entry.userId}:${entry.rank}:${index}`"
            class="profile-rank-row"
            role="listitem"
          >
            <span
              class="profile-rank-number"
              :class="{ 'is-top': Number(entry.rank) > 0 && Number(entry.rank) <= 3 }"
              >{{ entry.rank }}</span
            >
            <Avatar
              :src="normalizeCoverUrl(entry.avatarUrl, 120)"
              :size="36"
              class="profile-rank-avatar"
            />
            <div class="profile-rank-user">
              <strong>{{ entry.nickname }}</strong>
              <span v-if="entry.speed">{{ entry.speed }} 听歌值</span>
            </div>
            <span class="profile-rank-points">{{ entry.points }}</span>
          </div>
        </div>
      </div>
      <template #footer>
        <div class="profile-rank-footer">
          <Button
            variant="outline"
            size="default"
            :loading="listeningRankLoading"
            :disabled="listeningRankLoading"
            @click="refreshListeningRanks"
            >刷新</Button
          >
          <div class="profile-rank-pager">
            <Button
              variant="unstyled"
              size="icon"
              class="action-icon profile-rank-page-btn"
              tooltip="上一页"
              aria-label="上一页"
              :disabled="listeningRankPage <= 1 || listeningRankLoading"
              @click="previousListeningRankPage"
            >
              <Icon :icon="iconChevronLeft" width="16" height="16" />
            </Button>
            <span
              v-if="listeningRankLoading && listeningRankEntries.length > 0"
              class="profile-rank-spinner is-small"
              aria-hidden="true"
            ></span>
            <span class="profile-rank-page-number">{{ listeningRankPage }}</span>
            <Button
              variant="unstyled"
              size="icon"
              class="action-icon profile-rank-page-btn"
              tooltip="下一页"
              aria-label="下一页"
              :disabled="!listeningRankHasNextPage || listeningRankLoading"
              @click="nextListeningRankPage"
            >
              <Icon :icon="iconChevronRight" width="16" height="16" />
            </Button>
          </div>
          <Button size="default" @click="showGradeDetail = false">继续听歌</Button>
        </div>
      </template>
    </Dialog>

    <Dialog
      v-model:open="showMembershipGrowth"
      title="会员成长值"
      show-close
      no-scroll
      content-class="profile-membership-growth-dialog"
    >
      <div class="profile-membership-growth">
        <div class="profile-membership-growth-summary">
          <div class="profile-membership-growth-summary-head">
            <span>概念版会员成长</span>
            <Tag tone="accent">{{
              membershipGrowth.membershipGrade >= 0
                ? `Lv.${membershipGrowth.membershipGrade}`
                : '等级未知'
            }}</Tag>
          </div>
          <strong class="profile-membership-growth-score">{{
            membershipGrowth.membershipScore >= 0
              ? membershipGrowth.membershipScore.toLocaleString()
              : '—'
          }}</strong>
          <span class="profile-membership-growth-caption">当前成长值</span>
        </div>
        <dl class="profile-membership-growth-facts">
          <div>
            <dt>概念版会员</dt>
            <dd>{{ membershipGrowth.conceptMembershipStatus }}</dd>
          </div>
          <div>
            <dt>每日听歌配额</dt>
            <dd>
              {{
                membershipGrowth.conceptDailyQuota >= 0
                  ? membershipGrowth.conceptDailyQuota.toLocaleString()
                  : '—'
              }}
            </dd>
          </div>
          <div>
            <dt>主站年费类型</dt>
            <dd>{{ membershipGrowth.annualMembershipType }}</dd>
          </div>
        </dl>
      </div>
      <template #footer>
        <div class="profile-membership-growth-footer">
          <Button
            variant="outline"
            size="default"
            :loading="membershipRefreshing"
            :disabled="membershipRefreshing"
            @click="refreshMembershipProfile"
            >刷新</Button
          >
          <Button size="default" @click="showMembershipGrowth = false">知道了</Button>
        </div>
      </template>
    </Dialog>

    <Dialog
      v-model:open="showDeviceManager"
      title="登录设备管理"
      contentClass="login-device-dialog"
      :showClose="true"
    >
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-3">
          <div>
            <p class="text-[13px] font-bold text-text-main">{{ loginDeviceSummary }}</p>
          </div>
          <Button
            variant="unstyled"
            size="icon"
            class="action-icon flex items-center justify-center text-[var(--icon-main)] hover:bg-[var(--control-hover-bg)] hover:text-text-main"
            tooltip="刷新登录设备"
            aria-label="刷新登录设备"
            :disabled="loginDeviceStore.loading"
            @click="refreshLoginDevices"
          >
            <Icon
              :icon="iconRefreshCw"
              width="15"
              height="15"
              :class="loginDeviceStore.loading ? 'animate-spin' : ''"
            />
          </Button>
        </div>

        <div v-if="loginDeviceStore.error" class="text-[12px] font-bold text-red-500">
          {{ loginDeviceStore.error }}
        </div>

        <div
          v-if="loginDeviceStore.loading && loginDevices.length === 0"
          class="py-10 text-center text-[13px] text-text-secondary font-bold"
        >
          正在获取登录设备
        </div>
        <div
          v-else-if="loginDevices.length === 0"
          class="py-10 text-center text-[13px] text-text-secondary font-bold"
        >
          暂无登录设备记录
        </div>
        <div v-else class="space-y-2">
          <div
            v-for="device in loginDevices"
            :key="device.id"
            class="login-device-row flex items-center gap-3 p-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--control-muted-bg)]"
          >
            <div
              :class="[
                'w-10 h-10 rounded-xl flex items-center justify-center shrink-0',
                device.isCurrent
                  ? 'bg-primary/15 text-primary-text'
                  : 'bg-[var(--control-hover-bg)]',
              ]"
            >
              <Icon :icon="iconSmartphone" width="20" height="20" />
            </div>
            <div class="flex-1 min-w-0">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-[13px] font-black truncate">{{ device.title }}</span>
                <Tag v-if="device.isCurrent" tone="accent" class="shrink-0">本机</Tag>
                <Tag
                  v-if="device.isNew && !device.isCurrent"
                  color="var(--state-success)"
                  class="shrink-0"
                  >新设备</Tag
                >
              </div>
              <p class="text-[11px] text-text-secondary font-bold truncate">
                {{ formatDeviceDetailLine(device) }}
              </p>
              <p class="text-[11px] text-text-secondary font-bold truncate">
                {{ formatDeviceActivityLine(device) }}
              </p>
            </div>
            <Button
              v-if="!device.isCurrent"
              variant="danger"
              size="default"
              :disabled="!device.canKick"
              :loading="loginDeviceStore.kickingId === device.id"
              class="shrink-0"
              @click="requestKickDevice(device)"
            >
              <span>移除</span>
            </Button>
          </div>
        </div>
      </div>
    </Dialog>

    <Dialog
      v-model:open="showKickConfirm"
      title="移除登录设备"
      :description="`移除“${pendingKickDevice?.title || '该设备'}”后，该设备需要重新登录。`"
    >
      <template #footer>
        <Button
          variant="danger"
          size="default"
          :loading="
            Boolean(pendingKickDevice && loginDeviceStore.kickingId === pendingKickDevice.id)
          "
          @click="confirmKickDevice"
        >
          确认移除
        </Button>
        <Button variant="outline" size="default" @click="showKickConfirm = false">取消</Button>
      </template>
    </Dialog>
  </PageScrollContainer>
</template>

<style scoped>
.profile-content {
  width: 100%;
  padding: 16px 24px 24px;
}
.profile-page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 20px;
}
.profile-overview {
  border: 1px solid var(--content-panel-border);
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  overflow: hidden;
  margin-bottom: 20px;
}
.profile-overview-main {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding: 18px 20px;
}
.profile-identity {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  flex: 1;
}
.profile-avatar-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid transparent;
  cursor: pointer;
}
.profile-avatar-button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 4px;
}
.profile-identity-copy {
  display: grid;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.profile-identity-labels {
  justify-content: flex-end;
  align-self: flex-start;
  flex: 0 1 auto;
  max-width: 60%;
}
.profile-social-labels {
  margin-top: 6px;
}
.profile-name-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.profile-name-line h2 {
  font-size: 20px;
  font-weight: 700;
  line-height: 1.3;
  overflow-wrap: anywhere;
  margin-right: 4px;
}
.profile-signature {
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.profile-stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  padding: 12px 20px;
  border-top: 1px solid var(--border-subtle);
}
.profile-stat {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-width: 0;
  padding: 4px 8px;
}
.profile-stat + .profile-stat::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  width: 1px;
  height: 18px;
  transform: translateY(-50%);
  background: var(--border-subtle);
}
.profile-stat-value {
  font-size: 18px;
  font-weight: 600;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
}
.profile-grade-stat .profile-stat-value {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 16px;
}
.profile-stat-label {
  font-size: 12px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}
.profile-social-stat {
  border-top: 0;
  border-right: 0;
  border-bottom: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-main);
  cursor: pointer;
  transition: color var(--motion-duration-fast) var(--motion-ease-standard);
}
.profile-social-stat:hover {
  color: var(--color-primary-text);
}
.profile-social-stat:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.profile-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  container: profile-details / inline-size;
  gap: 24px;
  padding: 24px;
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
}
.profile-account-summary {
  display: grid;
  gap: 24px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.5;
}
.profile-account-summary dl {
  display: grid;
  align-content: start;
  gap: 18px 24px;
  min-width: 0;
  margin: 0;
}
.profile-account-basics,
.profile-account-times,
.profile-account-student {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.profile-account-summary dl > div {
  display: grid;
  align-content: start;
  gap: 8px;
  min-width: 0;
}
.profile-account-summary dt {
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-account-summary dd {
  margin: 0;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.profile-memberships {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  padding-top: 20px;
  border-top: 1px solid var(--border-subtle);
}
.profile-membership {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-inline: 20px;
  min-width: 0;
}
.profile-membership:first-child {
  padding-left: 0;
}
.profile-membership:last-child {
  padding-right: 0;
}
.profile-membership + .profile-membership {
  border-left: 1px solid var(--border-subtle);
}
.profile-membership-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  color: var(--icon-main);
}
.profile-membership-icon.is-music {
  color: color-mix(in srgb, var(--state-success) 68%, var(--color-text-main));
}
.profile-membership-icon.is-concept {
  color: color-mix(in srgb, #8b5cf6 68%, var(--color-text-main));
}
.profile-membership-icon.is-super {
  color: color-mix(in srgb, #f97316 68%, var(--color-text-main));
}
.profile-membership-icon.is-deluxe {
  color: color-mix(in srgb, #e8a317 68%, var(--color-text-main));
}
.profile-membership-copy {
  min-width: 0;
}
.profile-membership-copy h4 {
  font-size: 13px;
  font-weight: 500;
}
.profile-expiry {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-secondary);
  text-align: left;
}
.profile-expiry > span {
  overflow-wrap: anywhere;
}
.profile-expiry-info {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex: none;
  border-radius: var(--radius-control);
  color: var(--icon-main);
  cursor: pointer;
}
.profile-expiry-info:hover {
  color: var(--color-text-main);
}
.profile-expiry-details {
  display: grid;
  gap: 8px;
  font-size: 12px;
  min-width: 190px;
}
.profile-expiry-details > div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
}
.profile-expiry-details dt {
  color: var(--color-text-secondary);
}
.profile-expiry-details dd {
  font-weight: 500;
}
@container profile-details (max-width: 680px) {
  .profile-membership {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding-inline: 16px;
  }
  .profile-membership-icon {
    width: 24px;
    height: 24px;
  }
}
@container profile-details (max-width: 440px) {
  .profile-account-basics,
  .profile-account-times,
  .profile-account-student,
  .profile-memberships {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .profile-account-location {
    grid-column: 1 / -1;
  }
  .profile-membership {
    flex-direction: row;
    gap: 8px;
    padding-block: 12px;
  }
  .profile-membership:nth-child(odd) {
    border-left: 0;
    padding-left: 0;
  }
  .profile-membership:nth-child(n + 3) {
    border-top: 1px solid var(--border-subtle);
  }
}
@container profile-details (max-width: 360px) {
  .profile-account-times,
  .profile-account-student {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 600px) {
  .profile-content {
    padding: 16px;
  }
  .profile-page-header {
    flex-wrap: wrap;
    margin-bottom: 20px;
  }
  .profile-overview-main {
    flex-direction: column;
    padding: 16px;
    gap: 12px;
  }
  .profile-identity {
    flex: 1;
    gap: 12px;
  }
  .profile-name-line h2 {
    font-size: 18px;
  }
  .profile-identity-labels {
    order: -1;
    align-self: stretch;
    max-width: none;
  }
  .profile-stats {
    padding: 14px 8px;
  }
  .profile-stat {
    flex-direction: column;
    gap: 2px;
    padding: 2px 4px;
  }
  .profile-details {
    padding: 16px;
  }
}
:global(.profile-social-drawer-overlay) {
  background: var(--surface-scrim-bg);
}
:global(.drawer-panel.profile-social-drawer) {
  top: var(--drawer-safe-top);
  right: 12px;
  bottom: var(--drawer-safe-bottom);
  width: min(460px, calc(100vw - 24px));
  border-radius: var(--radius-popover);
  box-shadow: var(--shadow-dialog);
  overflow: hidden;
}
@media (max-width: 420px) {
  :global(.drawer-panel.profile-social-drawer) {
    --drawer-top-gap: 4px;
    --drawer-bottom-gap: 8px;
    right: 8px;
    width: min(460px, calc(100vw - 16px));
  }
}
.profile-social-shell {
  display: flex;
  min-height: 0;
  height: 100%;
  flex-direction: column;
}
.profile-social-header {
  border-bottom: 1px solid var(--border-subtle);
}
.profile-social-title {
  min-width: 0;
  flex: 1;
}
.profile-social-kicker {
  display: block;
  margin-bottom: 2px;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 700;
}
.profile-social-title h2 {
  overflow: hidden;
  color: var(--color-text-main);
  font-size: 18px;
  font-weight: 900;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-social-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-control);
  color: var(--icon-main);
  transition:
    background-color 160ms,
    color 160ms;
}
.profile-social-icon-btn:hover {
  background: var(--control-hover-bg);
  color: var(--color-text-main);
}
.profile-social-tabs {
  flex-shrink: 0;
  width: calc(100% - 28px);
  margin: 12px 14px;
}
.profile-social-list,
.profile-chat-panel {
  min-height: 0;
  flex: 1;
  overflow: auto;
  padding: 4px 12px 12px;
}
.profile-social-state {
  display: grid;
  min-height: 180px;
  place-items: center;
  gap: 10px;
  padding: 18px 20px;
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 700;
  text-align: center;
}
.profile-social-state p {
  max-width: 280px;
}
.profile-social-users {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.profile-social-user {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 12px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
}
.profile-social-avatar {
  width: 42px;
  height: 42px;
  border-radius: 999px;
}
.profile-social-user-main {
  min-width: 0;
  flex: 1;
}
.profile-social-user-line {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 8px;
}
.profile-social-user-line strong {
  overflow: hidden;
  color: var(--color-text-main);
  font-size: 13px;
  font-weight: 900;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-social-meta {
  flex-shrink: 0;
  align-self: stretch;
  display: flex;
  align-items: center;
  max-width: 100px;
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-social-user-main p {
  overflow: hidden;
  margin-top: 3px;
  color: var(--color-text-secondary);
  font-size: 11px;
  font-weight: 700;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-social-user-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
}
.profile-social-follow-btn {
  width: 96px;
  flex-shrink: 0;
  border-radius: var(--radius-control);
  font-weight: 700;
  white-space: nowrap;
}
.profile-social-follow-btn.is-unfollow {
  color: var(--color-text-secondary);
}
.profile-social-follow-btn.is-unfollow:hover:not(:disabled) {
  color: var(--color-text-main);
}
.profile-social-follow-icon {
  flex-shrink: 0;
  margin-right: 6px;
}
.profile-social-message-btn {
  flex-shrink: 0;
  gap: 5px;
}
.profile-chat-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 4px 2px 12px;
}
.profile-chat-message {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.profile-chat-message.is-self {
  flex-direction: row-reverse;
}
.profile-chat-avatar {
  width: 30px;
  height: 30px;
  border-radius: 999px;
}
.profile-chat-bubble-wrap {
  min-width: 0;
  max-width: 76%;
}
.profile-chat-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 4px;
}
.profile-chat-message.is-self .profile-chat-meta {
  justify-content: flex-end;
}
.profile-chat-meta strong {
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: 10px;
  font-weight: 800;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-chat-meta time {
  color: var(--color-text-secondary);
  font-size: 9px;
  font-weight: 700;
}
.profile-chat-bubble {
  overflow: hidden;
  padding: 9px 11px;
  border-radius: var(--radius-card) var(--radius-card) var(--radius-card);
  background: var(--control-muted-bg);
  color: var(--color-text-main);
  font-size: 12px;
  font-weight: 650;
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.profile-chat-message.is-self .profile-chat-bubble {
  border-radius: var(--radius-card) var(--radius-card) var(--radius-card) var(--radius-card);
  background: var(--color-primary);
  color: var(--color-on-primary);
}
.profile-chat-bubble img {
  display: block;
  max-width: 180px;
  max-height: 220px;
  border-radius: var(--radius-control);
  object-fit: contain;
}
.profile-chat-composer {
  display: flex;
  flex-shrink: 0;
  align-items: flex-end;
  gap: 12px;
  margin: 10px 12px 12px;
  padding: 10px 12px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-elevated);
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
.profile-chat-composer:focus-within {
  border-color: color-mix(in srgb, var(--color-primary) 55%, var(--control-border));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 8%, transparent);
}
.profile-chat-textarea {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  min-height: 32px;
  max-height: 112px;
  padding: 6px 4px;
  resize: none;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-main);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  field-sizing: content;
  user-select: text;
}
.profile-chat-textarea::placeholder {
  color: var(--color-text-secondary);
  opacity: 1;
}
.profile-chat-count {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.profile-chat-count.is-over-limit {
  color: var(--color-danger);
}
.profile-chat-send {
  display: inline-flex;
  min-width: 60px;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  font-weight: 600;
}
.grade-card {
  min-height: 176px;
  padding: 22px 20px 18px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  overflow: hidden;
  background: linear-gradient(
    135deg,
    rgba(var(--color-primary-rgb), 0.14),
    rgba(var(--color-primary-rgb), 0.03)
  );
}
.grade-card-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.grade-card-copy {
  min-width: 0;
  flex: 1 1 auto;
}
.grade-card-label {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--color-text-secondary);
}
.grade-card-level {
  margin-top: 4px;
  min-height: 34px;
  font-size: 30px;
  font-weight: 800;
  letter-spacing: -0.04em;
  line-height: 1.1;
}
.grade-planet {
  width: 88px;
  height: 76px;
  flex-shrink: 0;
  color: var(--color-primary-text);
}
.grade-planet-halo {
  fill: rgba(var(--color-primary-rgb), 0.06);
}
.grade-planet-disc {
  fill: var(--color-primary-text);
  stroke: rgba(var(--color-primary-rgb), 0.3);
  stroke-width: 2;
}
.grade-planet-grooves {
  stroke: var(--color-bg-main);
  stroke-opacity: 0.22;
}
.grade-planet-shine {
  stroke: white;
  stroke-opacity: 0.55;
  stroke-width: 2;
  stroke-linecap: round;
}
.grade-planet-label {
  fill: var(--color-primary);
}
.grade-planet-hole {
  fill: var(--color-bg-main);
}
.grade-planet-orbit {
  stroke: var(--color-primary);
  stroke-width: 2;
  stroke-linecap: round;
}
.grade-planet-moon {
  fill: var(--color-primary);
  stroke: var(--color-bg-main);
  stroke-width: 2;
}
.grade-planet-star {
  fill: currentColor;
  opacity: 0.65;
}
.grade-planet-note {
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linejoin: round;
}
@media (max-width: 420px) {
  .grade-planet {
    width: 72px;
    height: 62px;
  }
}
.grade-progress-meta {
  display: flex;
  flex-wrap: nowrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  margin: 18px 0 8px;
  font-size: 12px;
  line-height: 1.4;
}
.grade-progress-hint {
  min-width: 0;
  flex: 1 1 auto;
  white-space: nowrap;
}
.grade-progress-nums {
  flex: 0 0 auto;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.grade-progress-empty {
  margin-top: 16px;
  font-size: 12px;
  color: var(--color-text-secondary);
}
.grade-progress-track {
  height: 5px;
  overflow: hidden;
  border-radius: 99px;
  background: var(--border-subtle);
}
.grade-listen-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 16px 2px 4px;
  font-size: 12px;
  color: var(--color-text-secondary);
}
.grade-listen-row :deep(.rolling-number) {
  font-weight: 700;
  color: var(--color-text-main);
}
.grade-progress-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--color-primary);
}
.profile-avatar-button:disabled {
  cursor: wait;
}

.profile-editor-form {
  display: grid;
  gap: 16px;
}

.profile-editor-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.profile-editor-field {
  display: grid;
  gap: 7px;
  min-width: 0;
}

.profile-editor-field > span {
  font-size: 12px;
  font-weight: 800;
  color: var(--color-text-secondary);
}

.profile-editor-field > small {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-text-secondary);
}

.login-device-row {
  min-height: 76px;
}

/* ===== Next 个人中心：统一概览 + 听歌成长 + 会员权益 + 概念版听歌排行 ===== */
.profile-overview {
  container: profile-overview / inline-size;
}
.profile-overview-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: stretch;
}
.profile-identity-area {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  padding: 22px;
}
.profile-identity-labels {
  order: 0;
  justify-content: flex-start;
  align-self: stretch;
  flex: 1 1 auto;
  max-width: none;
}
.profile-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  margin-top: auto;
  padding: 0;
  border-top: 0;
}
.profile-stat {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 0;
  min-height: 46px;
  padding: 0;
}
.profile-stat + .profile-stat::before {
  display: none;
}
.profile-stat-value {
  font-size: 18px;
  font-weight: 600;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
}
.profile-stat-label {
  font-size: 12px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}
.profile-growth-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 22px;
  background: linear-gradient(
    90deg,
    color-mix(in srgb, var(--color-primary) 10%, transparent),
    color-mix(in srgb, var(--color-primary) 2.5%, transparent)
  );
}
.profile-growth-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.profile-growth-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
}
.profile-growth-kind {
  font-size: 11px;
  color: var(--color-text-secondary);
}
.profile-growth-spacer {
  flex: 1;
}
.profile-growth-details {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  font-size: 12px;
  color: var(--color-text-secondary);
  cursor: pointer;
}
.profile-growth-details:hover {
  color: var(--color-primary-text);
}
.profile-growth-level-row {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  margin-top: 6px;
}
.profile-growth-level {
  font-size: 34px;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.03em;
  color: var(--color-primary-text);
  font-variant-numeric: tabular-nums;
}
.profile-growth-points {
  padding-bottom: 4px;
  font-size: 11px;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.profile-growth-track {
  height: 6px;
  overflow: hidden;
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-text-secondary) 18%, transparent);
}
.profile-growth-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--color-primary);
}
.profile-growth-remaining {
  font-size: 11px;
  line-height: 1.5;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}
.profile-growth-times {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 14px;
  margin: 6px 0 0;
}
.profile-growth-times > div {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.profile-growth-times dd {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
  overflow-wrap: anywhere;
}
.profile-growth-times dt {
  font-size: 11px;
  color: var(--color-text-secondary);
}
.profile-memberships-section {
  margin-bottom: 20px;
  padding: 20px 24px 24px;
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  container: profile-memberships / inline-size;
}
.profile-memberships-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}
.profile-memberships-head h3 {
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text-main);
}
.profile-membership-growth-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  font-size: 12px;
  color: var(--color-text-secondary);
  text-align: right;
  cursor: pointer;
}
.profile-membership-growth-tag:hover {
  color: var(--color-primary-text);
}
.profile-membership-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.profile-membership-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px;
  border-radius: var(--radius-card);
  background: var(--control-muted-bg);
}
.profile-membership-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.profile-membership-head h4 {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
}
.profile-membership-card:not(.is-active) h4 {
  color: var(--color-text-secondary);
}
.profile-membership-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 18px;
  height: 18px;
  color: var(--color-text-secondary);
}
.profile-membership-icon.is-music {
  color: color-mix(in srgb, #10b981 68%, var(--color-text-main));
}
.profile-membership-icon.is-concept {
  color: color-mix(in srgb, #8b5cf6 68%, var(--color-text-main));
}
.profile-membership-icon.is-super {
  color: color-mix(in srgb, #f97316 68%, var(--color-text-main));
}
.profile-membership-icon.is-deluxe {
  color: color-mix(in srgb, #e8a317 68%, var(--color-text-main));
}
.profile-membership-annual {
  flex: none;
}
.profile-membership-card .profile-expiry {
  margin: 0;
}
.profile-membership-paid {
  margin: 0;
  font-size: 11px;
  line-height: 1.5;
  color: var(--color-text-secondary);
}
.profile-details {
  display: block;
  padding: 24px;
  border-radius: var(--radius-card);
  background: var(--content-panel-bg);
  container: profile-details / inline-size;
}
.profile-account-summary {
  display: grid;
  gap: 24px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.5;
}
.profile-account-summary dl {
  display: grid;
  align-content: start;
  gap: 18px 24px;
  min-width: 0;
  margin: 0;
}
.profile-account-basics,
.profile-account-student {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.profile-account-summary dl > div {
  display: grid;
  align-content: start;
  gap: 8px;
  min-width: 0;
}
.profile-account-summary dt {
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-account-summary dd {
  margin: 0;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
@container profile-overview (max-width: 699px) {
  .profile-overview-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@container profile-memberships (max-width: 760px) {
  .profile-membership-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container profile-details (max-width: 440px) {
  .profile-account-basics,
  .profile-account-student {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .profile-account-location {
    grid-column: 1 / -1;
  }
}
@container profile-details (max-width: 360px) {
  .profile-account-student {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 600px) {
  .profile-content {
    padding: 16px;
  }
  .profile-page-header {
    flex-wrap: wrap;
    margin-bottom: 20px;
  }
  .profile-identity-area {
    padding: 16px;
    gap: 12px;
  }
  .profile-identity {
    gap: 12px;
  }
  .profile-name-line h2 {
    font-size: 18px;
  }
  .profile-growth-card {
    padding: 16px;
  }
  .profile-memberships-section {
    padding: 16px;
  }
  .profile-details {
    padding: 16px;
  }
}

.profile-rank-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}
.profile-rank-growth-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-primary) 9%, transparent);
}
.profile-rank-growth-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.profile-rank-growth-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
}
.profile-rank-speed-tag {
  flex: none;
}
.profile-rank-growth-score-row {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}
.profile-rank-growth-level {
  font-size: 30px;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.03em;
  color: var(--color-primary-text);
  font-variant-numeric: tabular-nums;
}
.profile-rank-growth-points {
  padding-bottom: 3px;
  font-size: 12px;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.profile-rank-growth-track {
  height: 5px;
  overflow: hidden;
  border-radius: 3px;
  background: color-mix(in srgb, var(--color-text-secondary) 16%, transparent);
}
.profile-rank-growth-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--color-primary);
}
.profile-rank-growth-remaining {
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}
.profile-rank-growth-facts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 12px;
  margin: 0;
}
.profile-rank-growth-facts > div {
  min-width: 0;
}
.profile-rank-growth-facts dd {
  margin: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text-main);
  overflow-wrap: anywhere;
}
.profile-rank-tabs {
  width: 100%;
}
.profile-rank-own-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
}
.profile-rank-own-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.profile-rank-own-item.is-right {
  align-items: flex-end;
  text-align: right;
}
.profile-rank-own-item span {
  font-size: 11px;
  color: var(--color-text-secondary);
}
.profile-rank-own-item strong {
  font-size: 16px;
  font-weight: 700;
  color: var(--color-primary-text);
  font-variant-numeric: tabular-nums;
}
.profile-rank-own-item.is-right strong {
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-main);
}
.profile-rank-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--radius-control);
  background: var(--control-muted-bg);
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-rank-error p {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
.profile-rank-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 160px;
  max-height: clamp(160px, calc(100vh - 480px), 420px);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.profile-rank-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 120px;
  font-size: 12px;
  color: var(--color-text-secondary);
  text-align: center;
}
.profile-rank-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 56px;
  padding: 0 6px;
  border-radius: var(--radius-control);
  flex: none;
}
.profile-rank-number {
  width: 28px;
  flex: none;
  text-align: center;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.profile-rank-number.is-top {
  color: var(--color-primary-text);
}
.profile-rank-avatar {
  flex: none;
  border-radius: 999px;
}
.profile-rank-user {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.profile-rank-user strong {
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  color: var(--color-text-main);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-rank-user span {
  font-size: 11px;
  color: var(--color-text-secondary);
}
.profile-rank-points {
  flex: none;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-main);
  font-variant-numeric: tabular-nums;
}
.profile-rank-spinner {
  display: inline-block;
  width: 16px;
  height: 16px;
  flex: none;
  border: 2px solid color-mix(in srgb, var(--color-text-secondary) 28%, transparent);
  border-top-color: var(--color-primary);
  border-radius: 999px;
  animation: profile-rank-spin 0.75s linear infinite;
}
.profile-rank-spinner.is-small {
  width: 14px;
  height: 14px;
}
@keyframes profile-rank-spin {
  to {
    transform: rotate(360deg);
  }
}
.profile-rank-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}
.profile-rank-pager {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.profile-rank-page-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-control);
  color: var(--icon-main);
}
.profile-rank-page-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.profile-rank-page-number {
  min-width: 18px;
  text-align: center;
  font-size: 12px;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
}
.profile-membership-growth {
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.profile-membership-growth-summary {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  border-radius: var(--radius-card);
  background: color-mix(in srgb, var(--color-primary) 8%, transparent);
}
.profile-membership-growth-summary-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-membership-growth-score {
  font-size: 36px;
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.04em;
  color: var(--color-primary-text);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.profile-membership-growth-caption {
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-membership-growth-facts {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin: 0;
}
.profile-membership-growth-facts > div {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.profile-membership-growth-facts dt {
  flex: none;
  font-size: 12px;
  color: var(--color-text-secondary);
}
.profile-membership-growth-facts dd {
  min-width: 0;
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-main);
  text-align: right;
  overflow-wrap: anywhere;
}
.profile-membership-growth-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}
</style>

<style>
.dialog-content.profile-grade-dialog {
  width: min(600px, 92vw);
  max-height: min(760px, calc(100vh - 96px));
  padding-top: 24px;
  padding-bottom: 24px;
  overflow: hidden;
}
.dialog-content.profile-grade-dialog .dialog-title {
  font-size: 16px;
}
.dialog-content.profile-grade-dialog .dialog-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.dialog-content.profile-membership-growth-dialog {
  width: min(460px, 92vw);
  max-height: min(760px, calc(100vh - 96px));
  padding-top: 24px;
  padding-bottom: 24px;
}
.dialog-content.profile-membership-growth-dialog .dialog-title {
  font-size: 16px;
}
.vip-expire-popover.echo-popover-content {
  padding: 12px 14px;
  border-color: var(--border-subtle);
}

.dialog-content.login-device-dialog {
  width: min(480px, 92vw);
  max-height: min(720px, calc(100vh - 140px));
}

.dialog-content.profile-editor-dialog {
  width: min(520px, 92vw);
  max-height: min(760px, calc(100vh - 100px));
}

.profile-editor-dialog .profile-editor-select,
.profile-editor-dialog .profile-editor-select > span,
.profile-editor-dialog .profile-editor-select-trigger {
  width: 100%;
}

.profile-editor-dialog .profile-editor-signature {
  min-height: 84px;
}
</style>
