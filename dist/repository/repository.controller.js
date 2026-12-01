"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.RepositoryController = void 0;
const common_1 = require("@nestjs/common");
const platform_express_1 = require("@nestjs/platform-express");
const multer_1 = require("multer");
const repository_service_1 = require("./repository.service");
const jwt_auth_guard_1 = require("../auth/jwt-auth.guard");
const current_user_decorator_1 = require("../auth/current-user.decorator");
const update_finding_status_dto_1 = require("../audit/dto/update-finding-status.dto");
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
let RepositoryController = class RepositoryController {
    repositoryService;
    constructor(repositoryService) {
        this.repositoryService = repositoryService;
    }
    create(user, file, provider) {
        if (!file)
            throw new common_1.BadRequestException('Upload a .zip file under the "file" field');
        if (!file.originalname.toLowerCase().endsWith('.zip')) {
            throw new common_1.BadRequestException('Only .zip archives are supported');
        }
        return this.repositoryService.createScanJob(user, file, provider);
    }
    findRecent(user, limit) {
        return this.repositoryService.findRecent(user, limit ? Number(limit) : undefined);
    }
    findOne(user, id) {
        return this.repositoryService.findOne(user, id);
    }
    remove(user, id) {
        return this.repositoryService.remove(user, id);
    }
    republish(user, id) {
        return this.repositoryService.republishPrFeedback(user, id);
    }
    setFindingStatus(user, scanFileId, index, dto) {
        return this.repositoryService.setFindingStatus(user, scanFileId, index, dto.status, {
            reason: dto.reason,
            comment: dto.comment,
        });
    }
};
exports.RepositoryController = RepositoryController;
__decorate([
    (0, common_1.Post)(),
    (0, common_1.UseInterceptors)((0, platform_express_1.FileInterceptor)('file', {
        storage: (0, multer_1.memoryStorage)(),
        limits: { fileSize: MAX_UPLOAD_BYTES },
    })),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.UploadedFile)()),
    __param(2, (0, common_1.Body)('provider')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, Object, String]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "create", null);
__decorate([
    (0, common_1.Get)(),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Query)('limit')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "findRecent", null);
__decorate([
    (0, common_1.Get)(':id'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "findOne", null);
__decorate([
    (0, common_1.Delete)(':id'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "remove", null);
__decorate([
    (0, common_1.Post)(':id/publish'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Param)('id')),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "republish", null);
__decorate([
    (0, common_1.Patch)('scan-files/:scanFileId/findings/:index'),
    __param(0, (0, current_user_decorator_1.CurrentUser)()),
    __param(1, (0, common_1.Param)('scanFileId')),
    __param(2, (0, common_1.Param)('index', common_1.ParseIntPipe)),
    __param(3, (0, common_1.Body)()),
    __metadata("design:type", Function),
    __metadata("design:paramtypes", [Object, String, Number, update_finding_status_dto_1.UpdateFindingStatusDto]),
    __metadata("design:returntype", void 0)
], RepositoryController.prototype, "setFindingStatus", null);
exports.RepositoryController = RepositoryController = __decorate([
    (0, common_1.Controller)('repository'),
    (0, common_1.UseGuards)(jwt_auth_guard_1.JwtAuthGuard),
    __metadata("design:paramtypes", [repository_service_1.RepositoryService])
], RepositoryController);
//# sourceMappingURL=repository.controller.js.map