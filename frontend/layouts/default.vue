<template>
  <div class="layout">
    <!-- Global Header -->
    <header class="layout__header">
      <div class="layout__header-content">
        <NuxtLink to="/" class="layout__title-link">
          <h1 class="layout__title">nona-metadata</h1>
        </NuxtLink>
        <nav class="layout__nav" aria-label="Main">
          <NuxtLink
            to="/"
            class="layout__nav-link"
            exact-active-class="layout__nav-link--active"
            aria-label="Library"
          >
            <i class="pi pi-home" aria-hidden="true"></i>
            <span>Library</span>
          </NuxtLink>
          <NuxtLink
            to="/processing-jobs"
            class="layout__nav-link"
            active-class="layout__nav-link--active"
            aria-label="Jobs"
          >
            <i class="pi pi-list" aria-hidden="true"></i>
            <span>Jobs</span>
          </NuxtLink>
          <NuxtLink
            to="/cache"
            class="layout__nav-link"
            active-class="layout__nav-link--active"
            aria-label="Cache"
          >
            <i class="pi pi-database" aria-hidden="true"></i>
            <span>Cache</span>
          </NuxtLink>
        </nav>
      </div>
    </header>

    <!-- Page Content -->
    <main class="layout__content">
      <slot />
    </main>
  </div>
</template>

<style lang="scss" scoped>
.layout {
  min-height: 100vh;
  display: flex;
  flex-direction: column;

  &__header {
    top: 0;
    z-index: 50;
    background: var(--surface-card);

    &-content {
      max-width: 1200px;
      margin: 0 auto;
      padding: 0.5rem 0.75rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;

      @media (min-width: 768px) {
        padding: 1rem 1.5rem;
      }
    }
  }

  &__title {
    &-link {
      text-decoration: none;
      color: inherit;
      flex-shrink: 0;
    }

    font-size: 1.125rem;
    font-weight: 700;
    color: white;
    margin: 0;
    cursor: pointer;
    transition: opacity 0.2s ease;

    @media (min-width: 768px) {
      font-size: 1.5rem;
    }

    &:hover {
      opacity: 0.9;
    }
  }

  &__nav {
    display: flex;
    align-items: center;
    gap: 0.25rem;

    &-link {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.5rem 0.6rem;
      min-height: 2.5rem;
      border-radius: 6px;
      text-decoration: none;
      color: inherit;
      font-size: 0.8rem;
      opacity: 0.8;
      white-space: nowrap;

      i {
        font-size: 0.9rem;
      }

      &:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.06);
      }

      &--active {
        opacity: 1;
        background: rgba(56, 189, 248, 0.15);
      }

      @media (min-width: 768px) {
        font-size: 0.95rem;
        padding: 0.5rem 0.85rem;
      }
    }
  }

  &__content {
    flex: 1;
    padding: 0.5rem;
    max-width: 1200px;
    margin: 0 auto;
    width: 100%;

    @media (min-width: 768px) {
      padding: 2rem 1.5rem;
    }

    @media (min-width: 1024px) {
      padding: 2rem;
    }
  }
}

@media (max-width: 479px) {
  .layout__nav-link span {
    display: none;
  }

  .layout__nav-link {
    padding: 0.5rem 0.65rem;
  }
}
</style>
