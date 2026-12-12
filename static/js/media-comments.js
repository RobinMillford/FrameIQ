// File: static/js/media-comments.js
// Film page comments functionality

class MediaCommentsManager {
    constructor(mediaId, mediaType, options = {}) {
        this.mediaId = mediaId;
        this.mediaType = mediaType;
        this.episodeTag = options.episodeTag || '';
        this.filterByEpisode = Boolean(this.episodeTag && options.filterByEpisode !== false);
        this.comments = [];
        this.init();
    }

    setEpisodeFilter(enabled) {
        this.filterByEpisode = Boolean(enabled && this.episodeTag);
        this.renderComments();
    }

    _splitEpisodePrefix(rawContent) {
        const text = String(rawContent || '');
        const match = text.match(/^\[(S\d{1,4}E\d{1,4})\]\s*([\s\S]*)$/i);
        if (!match) return { tag: null, text };
        return { tag: match[1].toUpperCase(), text: match[2] };
    }

    async init() {
        await this.loadComments();
        this.renderComments();
        this.setupEventListeners();
    }

    async loadComments() {
        try {
            const response = await fetch(`/api/media/${this.mediaId}/comments?media_type=${this.mediaType}`);
            if (response.ok) {
                const data = await response.json();
                this.comments = data.comments || [];
            }
        } catch (error) {
        }
    }

    /** Lazily resolve the shared DOM-safety library (loaded by base.html). */
    dom() {
        return window.FrameIQDOM;
    }

    /** Resolve CSRF token for standalone pages that do not extend base.html. */
    csrfHeaders(extra = {}) {
        const headers = Object.assign({}, extra);
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && meta.content) {
            headers['X-CSRFToken'] = meta.content;
        } else {
            const m = document.cookie.match(/csrf_token=([^;]+)/);
            if (m) headers['X-CSRFToken'] = m[1];
        }
        return headers;
    }

    /**
     * A `/profile/<name>` link, or a plain span when the name is unusable.
     *
     * F35: the username was interpolated raw into a quoted `href`, so a double
     * quote in a username closed the attribute and the remainder became live
     * markup. Escaping alone would not be enough — the value is a URL *path
     * component*, so it is percent-encoded AND run through the URL policy.
     */
    profileLink(D, username, className) {
        const name = String(username == null ? '' : username);
        const href = D.safeLinkUrl('/profile/' + encodeURIComponent(name));
        if (!href) {
            return D.el('span', { class: className, text: name });
        }
        return D.el('a', { class: className, href: href, text: name });
    }

    renderComments() {
        const container = document.getElementById('media-comments-list');
        if (!container) return;

        const visible = this.filterByEpisode && this.episodeTag
            ? this.comments.filter((c) => this._splitEpisodePrefix(c.content).tag === this.episodeTag.toUpperCase())
            : this.comments;

        if (visible.length === 0) {
            container.innerHTML = this.filterByEpisode && this.episodeTag
                ? `<p class="text-gray-400 text-center py-8">No comments for ${this.episodeTag} yet. Start the episode discussion!</p>`
                : `<p class="text-gray-400 text-center py-8">No comments yet. Be the first to share your thoughts!</p>`;
            return;
        }

        const D = this.dom();
        if (!D) return;   // fail closed rather than build an unsafe string

        const frag = document.createDocumentFragment();
        visible.forEach(comment => {
            const id = D.safeId(comment.id);
            const username = comment.user ? comment.user.username : '';
            const initial = String(username || '').charAt(0).toUpperCase();

            const bubble = D.el('div', {
                class: 'w-10 h-10 rounded-full bg-indigo-600 flex items-center '
                     + 'justify-center text-white font-bold',
                text: initial,
            });

            const meta = D.el('div', { class: 'flex items-center gap-2 mb-1' }, [
                this.profileLink(
                    D, username,
                    'font-semibold text-indigo-400 hover:text-indigo-300'),
                D.el('span', {
                    class: 'text-gray-500 text-sm',
                    text: this.formatDate(comment.created_at),
                }),
            ]);
            if (comment.updated_at && comment.updated_at !== comment.created_at) {
                meta.appendChild(D.el('span', {
                    class: 'text-gray-500 text-xs', text: '(edited)',
                }));
            }

            const parsed = this._splitEpisodePrefix(comment.content);
            if (parsed.tag) {
                meta.appendChild(D.el('span', {
                    class: 'text-[10px] font-semibold px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30',
                    text: parsed.tag,
                }));
            }

            const body = D.el('div', { class: 'flex-1' }, [
                meta,
                D.el('p', {
                    class: 'text-gray-300 whitespace-pre-wrap',
                    text: D.text(parsed.text),
                }),
            ]);

            // Behaviour by listener, not by an inline handler string built from
            // a data value — the pattern F21 removed and this file still had.
            if (comment.is_author && id !== null) {
                const editBtn = D.el('button', {
                    class: 'text-sm text-indigo-400 hover:text-indigo-300',
                    text: 'Edit',
                });
                editBtn.addEventListener('click', () => this.editComment(id));

                const delBtn = D.el('button', {
                    class: 'text-sm text-red-400 hover:text-red-300',
                    text: 'Delete',
                });
                delBtn.addEventListener('click', () => this.deleteComment(id));

                body.appendChild(D.el('div', { class: 'flex gap-2 mt-2' },
                    [editBtn, delBtn]));
            }

            const item = D.el('div', {
                class: 'comment-item bg-gray-800 rounded-lg p-4 mb-3',
            });
            if (id !== null) item.dataset.commentId = String(id);
            item.appendChild(D.el('div', { class: 'flex items-start gap-3' }, [
                D.el('div', { class: 'flex-shrink-0' }, [bubble]),
                body,
            ]));
            frag.appendChild(item);
        });

        container.innerHTML = '';
        container.appendChild(frag);
    }

    setupEventListeners() {
        const form = document.getElementById('comment-form');
        if (form) {
            form.addEventListener('submit', (e) => {
                e.preventDefault();
                this.submitComment();
            });
        }
    }

    async submitComment() {
        const textarea = document.getElementById('comment-input');
        if (!textarea) return;

        const raw = textarea.value.trim();
        if (!raw) {
            this.showMessage('Comment cannot be empty', 'error');
            return;
        }
        const tagPrefix = `[${this.episodeTag.toUpperCase()}] `;
        const content = (this.filterByEpisode && this.episodeTag && !raw.toUpperCase().startsWith(`[${this.episodeTag.toUpperCase()}]`))
            ? `${tagPrefix}${raw}`.slice(0, 5000)
            : raw;

        try {
            const response = await fetch(`/api/media/${this.mediaId}/comments`, {
                method: 'POST',
                headers: this.csrfHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({
                    content: content,
                    media_type: this.mediaType
                })
            });

            if (response.ok) {
                const data = await response.json();
                this.comments.push(data.comment);
                this.renderComments();
                textarea.value = '';
                this.showMessage('Comment added!', 'success');
            } else {
                const error = await response.json();
                this.showMessage(error.error || 'Failed to add comment', 'error');
            }
        } catch (error) {
            this.showMessage('An error occurred', 'error');
        }
    }

    async editComment(commentId) {
        const comment = this.comments.find(c => c.id === commentId);
        if (!comment) return;

        const newContent = prompt('Edit your comment:', comment.content);
        if (!newContent || newContent === comment.content) return;

        try {
            const response = await fetch(`/api/media/comments/${commentId}`, {
                method: 'PUT',
                headers: this.csrfHeaders({
                    'Content-Type': 'application/json'
                }),
                body: JSON.stringify({
                    content: newContent
                })
            });

            if (response.ok) {
                await this.loadComments();
                this.renderComments();
                this.showMessage('Comment updated!', 'success');
            } else {
                const error = await response.json();
                this.showMessage(error.error || 'Failed to update comment', 'error');
            }
        } catch (error) {
            this.showMessage('An error occurred', 'error');
        }
    }

    async deleteComment(commentId) {
        if (!confirm('Are you sure you want to delete this comment?')) return;

        try {
            const response = await fetch(`/api/media/comments/${commentId}`, {
                method: 'DELETE',
                headers: this.csrfHeaders()
            });

            if (response.ok) {
                this.comments = this.comments.filter(c => c.id !== commentId);
                this.renderComments();
                this.showMessage('Comment deleted!', 'success');
            } else {
                const error = await response.json();
                this.showMessage(error.error || 'Failed to delete comment', 'error');
            }
        } catch (error) {
            this.showMessage('An error occurred', 'error');
        }
    }

    formatDate(dateString) {
        const date = new Date(dateString);
        const now = new Date();
        const diffMs = now - date;
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        if (diffMins < 1) return 'Just now';
        if (diffMins < 60) return `${diffMins}m ago`;
        if (diffHours < 24) return `${diffHours}h ago`;
        if (diffDays < 7) return `${diffDays}d ago`;
        
        return date.toLocaleDateString();
    }

    showMessage(message, type) {
        const messageDiv = document.getElementById('comments-message');
        if (messageDiv) {
            messageDiv.textContent = message;
            messageDiv.className = type === 'success' ? 'text-green-400 text-sm mt-2' : 'text-red-400 text-sm mt-2';
            messageDiv.classList.remove('hidden');
            setTimeout(() => messageDiv.classList.add('hidden'), 3000);
        }
    }
}

// Initialize on page load
let commentsManager;
document.addEventListener('DOMContentLoaded', () => {
    const mediaId = document.body.dataset.mediaId;
    const mediaType = document.body.dataset.mediaType;
    const episodeTag = document.body.dataset.episodeTag || '';

    if (mediaId && mediaType) {
        commentsManager = new MediaCommentsManager(mediaId, mediaType, {
            episodeTag,
            filterByEpisode: Boolean(episodeTag),
        });
        window.commentsManager = commentsManager;
    }
});
