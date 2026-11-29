import db from './database/index.js';
import { normalizeWorkflowJson } from '../utils/shared/normalizeWorkflowShape.js';

class WorkflowModel {
  /**
   * Extract denormalized summary fields from workflow_data JSON string.
   * These are stored in separate columns for fast list/summary queries.
   */
  static _extractSummaryFields(workflowDataStr) {
    try {
      const data = JSON.parse(workflowDataStr);
      const nodes = Array.isArray(data.nodes) ? data.nodes : [];
      const nodeSummary = JSON.stringify(nodes.map(n => ({
        type: n.type || '',
        icon: n.icon || n.data?.icon || 'custom',
        label: n.text || n.data?.label || n.type || 'Unknown Tool',
      })));
      return {
        name: data.name || '',
        description: data.description || '',
        category: data.category || '',
        nodeSummary,
      };
    } catch {
      return { name: '', description: '', category: '', nodeSummary: '[]' };
    }
  }

  // Every write stores the one shape the canvas and the engine read, whichever
  // caller wrote it (normalizeWorkflowShape.js says why).
  static async createOrUpdate(id, workflowData, userId, isShareable) {
    workflowData = normalizeWorkflowJson(workflowData);
    try {
      if (!userId) throw Object.assign(new Error('Workflow owner required'), {status:401});
      const existingRow = await this.findOne(id);
      if (existingRow && existingRow.user_id !== userId) throw Object.assign(new Error('Workflow not found'), {status:404});
      const extracted = this._extractSummaryFields(workflowData);
      // Preserve existing category if the update sends an empty one
      const name = extracted.name;
      const description = extracted.description;
      const category = (extracted.category || (existingRow && existingRow.category) || '');
      const nodeSummary = extracted.nodeSummary;

      if (!existingRow) {
        return new Promise((resolve, reject) => {
          db.run(
            `INSERT INTO workflows
            (id, workflow_data, user_id, is_shareable, name, description, category, node_summary, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [id, workflowData, userId, isShareable ? 1 : 0, name, description, category, nodeSummary],
            function (err) {
              if (err) reject(err);
              else resolve({ changes: this.changes });
            }
          );
        });
      } else {
        return new Promise((resolve, reject) => {
          db.run(
            `UPDATE workflows
              SET workflow_data = ?,
                  is_shareable  = ?,
                  name          = ?,
                  description   = ?,
                  category      = ?,
                  node_summary  = ?,
                  updated_at    = CURRENT_TIMESTAMP
              WHERE id = ? AND user_id = ?`,
            [workflowData, isShareable ? 1 : 0, name, description, category, nodeSummary, id, userId],
            function (err) {
              if (err) reject(err);
              else resolve({ changes: this.changes });
            }
          );
        });
      }
    } catch (error) {
      throw error;
    }
  }
  static update(id, workflowData, userId) {
    workflowData = normalizeWorkflowJson(workflowData);
    const { name, description, category, nodeSummary } = this._extractSummaryFields(workflowData);
    return new Promise((resolve, reject) => {
      db.run(
        `UPDATE workflows
         SET workflow_data = ?, name = ?, description = ?, category = ?, node_summary = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND user_id = ?`,
        [workflowData, name, description, category, nodeSummary, id, userId],
        function (err) {
          if (err) reject(err);
          else resolve(this.changes);
        }
      );
    });
  }
  static delete(id, userId) {
    // Soft-delete: preserves FK-referenced history (workflow_executions, node_executions, tasks, etc.)
    return new Promise((resolve, reject) => {
      db.run(
        'UPDATE workflows SET deleted_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
        [id, userId],
        function (err) {
          if (err) reject(err);
          else resolve(this.changes);
        }
      );
    });
  }
  static create(id, workflowData, userId) {
    workflowData = normalizeWorkflowJson(workflowData);
    return new Promise((resolve, reject) => {
      db.run('INSERT INTO workflows (id, workflow_data, user_id) VALUES (?, ?, ?)', [id, workflowData, userId], function (err) {
        if (err) reject(err);
        else resolve(this.lastID);
      });
    });
  }
  static findAllByUserId(userId) {
    return new Promise((resolve, reject) => {
      db.all('SELECT * FROM workflows WHERE user_id = ? AND deleted_at IS NULL', [userId], (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
  /**
   * Lightweight summary query — returns only denormalized metadata columns.
   * Skips workflow_data entirely for fast list/summary views.
   */
  static findAllSummaryByUserId(userId) {
    return new Promise((resolve, reject) => {
      db.all(
        `SELECT id, user_id, name, description, category, node_summary, status, is_shareable, created_at, updated_at
         FROM workflows WHERE user_id = ? AND deleted_at IS NULL`,
        [userId],
        (err, rows) => {
          if (err) reject(err);
          else resolve(rows);
        }
      );
    });
  }
  /**
   * Find workflows by user and status filter.
   * Uses lightweight columns (no workflow_data) for list views.
   */
  static findByUserIdAndStatus(userId, statuses) {
    return new Promise((resolve, reject) => {
      const placeholders = statuses.map(() => '?').join(',');
      const query = `SELECT id, user_id, name, description, category, node_summary, status, is_shareable, created_at, updated_at
                     FROM workflows WHERE user_id = ? AND status IN (${placeholders}) AND deleted_at IS NULL`;
      db.all(query, [userId, ...statuses], (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
  static findOne(id) {
    return new Promise((resolve, reject) => {
      db.get('SELECT * FROM workflows WHERE id = ? AND deleted_at IS NULL', [id], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }
  static updateStatus(id, status) {
    return new Promise((resolve, reject) => {
      db.run('UPDATE workflows SET status = ? WHERE id = ?', [status, id], function (err) {
        if (err) {
          console.error(`Error updating workflow status: ${err.message}`);
          reject(err);
        } else {
          console.log(`Workflow ${id} status updated to ${status}`);
          resolve(this.changes);
        }
      });
    });
  }
  static findByStatus(statuses) {
    return new Promise((resolve, reject) => {
      const placeholders = statuses.map(() => '?').join(',');
      db.all(`SELECT * FROM workflows WHERE status IN (${placeholders}) AND deleted_at IS NULL`, statuses, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
  static async findByStatusBatch(statuses, limit, offset) {
    return new Promise((resolve, reject) => {
      const placeholders = statuses.map(() => '?').join(',');
      const query = `
        SELECT id, user_id, workflow_data, status
        FROM workflows
        WHERE status IN (${placeholders}) AND deleted_at IS NULL
        LIMIT ? OFFSET ?
      `;
      db.all(query, [...statuses, limit, offset], (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
}

export default WorkflowModel;
