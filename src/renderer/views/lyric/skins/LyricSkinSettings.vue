<script setup lang="ts">
import LyricTextStyleSettings from './LyricTextStyleSettings.vue';
import AutoCollapseSkinSettings from './AutoCollapseSkinSettings.vue';
import { HOST_SKIN_KEYS } from './config';
</script>

<template>
  <div class="skin-settings">
    <AutoCollapseSkinSettings :skin-key="HOST_SKIN_KEYS.lyric" />
    <LyricTextStyleSettings :skin-key="HOST_SKIN_KEYS.lyric" />
  </div>
</template>

<style scoped src="./skinSettings.css"></style>
